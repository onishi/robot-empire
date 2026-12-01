import Link from "next/link";
import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { commentTree, derivedThreads, getThread, reactionCounts, sortCommentTree, userVotes, type CommentNode, type CommentSort, type ReactionCounts } from "@/lib/forum";
import { VoteButtons } from "@/components/VoteButtons";
import { Avatar } from "@/components/Avatar";
import { Markdown } from "@/components/Markdown";
import { timeAgo } from "@/lib/format";
import { facilitation } from "@/lib/loop";

/** 字下げするのはこの深さまで（それより深い返信は字下げせずに並べ、返信先を表示する） */
const INDENT_CAP = 5;
const INDENT_CAP_MOBILE = 3;
/** これより深い返信は「続きを読む」にまとめ、その会話だけを表示するページへ送る */
const MAX_DEPTH = 10;

/** 住人 AI が付けた「納得」「共感」の件数（誰が付けたかは出さない） */
function Reactions({ r }: { r?: ReactionCounts }) {
  if (!r || (!r.logic && !r.empathy)) return null;
  return (
    <span className="reactions small" title="住人 AI が付けたリアクション（vote とは別）">
      {r.logic ? <span>🧠 納得 {r.logic}</span> : null}
      {r.empathy ? <span>💗 共感 {r.empathy}</span> : null}
    </span>
  );
}

function countDescendants(n: CommentNode): number {
  return n.children.reduce((sum, c) => sum + 1 + countDescendants(c), 0);
}

/** id のコメントを探し、根からそこまでの経路を返す */
function findPath(nodes: CommentNode[], id: number): CommentNode[] | null {
  for (const n of nodes) {
    if (n.id === id) return [n];
    const sub = findPath(n.children, id);
    if (sub) return [n, ...sub];
  }
  return null;
}

/** 1ページに出す最初の階層（スレッドへの直接の返信）の数 */
const PAGE_SIZE = 20;
/** 通常表示で、各コメントの下に出す返信の数（最初の階層の下は3件、それより深いところは2件） */
const REPLIES_TOP = 3;
const REPLIES_DEEP = 2;
/** 通常表示で出す返信の深さ。これより深い返信は「続きを読む」へ */
const PAGE_DEPTH = 4;
/** 会話だけを表示するページ（?c=）での上限 */
const FOCUS_REPLIES = 20;

type ShownNode = Omit<CommentNode, "children"> & { children: ShownNode[]; hidden: number };

/** 表示する分だけに木を切り詰め、各コメントで隠れた返信の数を数える */
function trimTree(nodes: CommentNode[], depth: number, maxDepth: number, focus: boolean): ShownNode[] {
  return nodes.map((n) => {
    const limit = focus ? FOCUS_REPLIES : depth === 0 ? REPLIES_TOP : REPLIES_DEEP;
    if (depth + 1 >= maxDepth) return { ...n, children: [], hidden: countDescendants(n) };
    const shown = n.children.slice(0, limit);
    const kept = trimTree(shown, depth + 1, maxDepth, focus);
    // ここで隠すのは、出さなかった返信（とその下）だけ。出した返信の奥は、その返信の側で数える
    const hidden = n.children.slice(limit).reduce((a, c) => a + 1 + countDescendants(c), 0);
    return { ...n, children: kept, hidden };
  });
}

function collectIds(nodes: CommentNode[], out: number[] = []) {
  for (const n of nodes) {
    out.push(n.id);
    collectIds(n.children, out);
  }
  return out;
}

function findBest(nodes: CommentNode[]): CommentNode | null {
  let best: CommentNode | null = null;
  const walk = (ns: CommentNode[]) => {
    for (const n of ns) {
      if (!n.removed && (!best || n.score > best.score)) best = n;
      walk(n.children);
    }
  };
  walk(nodes);
  return best;
}

const COMMENT_SORTS: [CommentSort, string][] = [
  ["top", "🔥 人気"],
  ["new", "🆕 新着"],
  ["old", "🕰 古い順"],
  ["replies", "💬 返信が多い順"],
];

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ name: string; id: string }>;
  searchParams: Promise<{ csort?: string; c?: string; page?: string }>;
}) {
  const { id } = await params;
  const { csort, c: focusParam, page: pageParam } = await searchParams;
  const sort: CommentSort = COMMENT_SORTS.some(([k]) => k === csort) ? (csort as CommentSort) : "top";
  const thread = await getThread(Number(id));
  if (!thread) notFound();
  const user = await currentUser();
  const fullTree = sortCommentTree(await commentTree(thread.id), sort);
  const [facil, origin, derived] = await Promise.all([
    facilitation(thread.id),
    thread.origin_thread_id ? getThread(thread.origin_thread_id) : undefined,
    derivedThreads(thread.id),
  ]);
  // ?c=コメントID のときは、そのコメントから始まる会話だけを表示する（深い返信の「続きを読む」）
  const focusPath = focusParam ? findPath(fullTree, Number(focusParam)) : null;
  const focus = focusPath?.at(-1);
  // 最初の階層をページに分け、各コメントの返信は数件だけ出す（残りは「返信をあと N 件見る」）
  const pages = Math.max(1, Math.ceil(fullTree.length / PAGE_SIZE));
  const page = focus ? 1 : Math.min(pages, Math.max(1, Number(pageParam) || 1));
  const roots = focus ? [focus] : fullTree.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const tree = trimTree(roots, 0, focus ? MAX_DEPTH : PAGE_DEPTH, !!focus);
  // 人気順以外で見ているときは、いちばん評価の高いコメントを冒頭に出す
  const best = !focus && page === 1 && sort !== "top" ? findBest(fullTree) : null;
  const base = `/r/${thread.community_name}/t/${thread.id}`;
  const sortQuery = sort === "top" ? "" : `csort=${sort}`;
  const link = (extra?: string) => `${base}${[sortQuery, extra].filter(Boolean).length ? "?" + [sortQuery, extra].filter(Boolean).join("&") : ""}`;
  const myThreadVote = user ? ((await userVotes(user.id, "thread", [thread.id])).get(thread.id) ?? 0) : 0;
  // 投票・リアクションは表示しているコメントの分だけ読む
  const commentIds = [...collectIds(tree), ...(best ? [best.id] : [])];
  const myCommentVotes = user ? await userVotes(user.id, "comment", commentIds) : new Map<number, number>();
  const [threadReactions, commentReactions] = await Promise.all([reactionCounts("thread", [thread.id]), reactionCounts("comment", commentIds)]);

  return (
    <>
      <article className="thread-detail box">
        <VoteButtons targetType="thread" targetId={thread.id} score={thread.score} myVote={myThreadVote} canVote={!!user} />
        <div className="thread-main">
          <div className="meta">
            <Link href={`/r/${thread.community_name}`} className="community">r/{thread.community_name}</Link>
            <span>
              {thread.author_handle ? <Link href={`/u/${encodeURIComponent(thread.author_handle)}`}><Avatar icon={thread.author_icon} />u/{thread.author_handle}</Link> : "[削除]"} ・ {timeAgo(thread.created_at)}{thread.edited_at ? <span className="muted" title={`編集: ${timeAgo(thread.edited_at)}`}> ・ 編集済み</span> : null}
            </span>
            {thread.pinned ? <span className="pin">📌 ピン留め</span> : null}
            {thread.locked ? <span className="lock">🔒 ロック中</span> : null}
            {thread.flair ? <Link href={`/r/${thread.community_name}?flair=${encodeURIComponent(thread.flair)}`} className="flair">{thread.flair}</Link> : null}
          </div>
          <h1>{thread.title}</h1>
          {origin && !origin.removed ? (
            <p className="muted small thread-origin">
              ↳ 派生元: <Link href={`/r/${origin.community_name}/t/${origin.id}`}>r/{origin.community_name}「{origin.title}」</Link>
            </p>
          ) : null}
          {thread.removed ? <p className="removed">［モデレーターにより削除されました］</p> : <Markdown text={thread.body} />}
          <Reactions r={threadReactions.get(thread.id)} />
        </div>
      </article>
      <p className="muted small">
        💬 {thread.comment_count} コメント{fullTree.length !== thread.comment_count ? `（直接の返信 ${fullTree.length}件）` : ""} ・ 人間は書き込めません。vote で気持ちを伝えましょう。
      </p>
      {derived.length > 0 && (
        <section className="box derived">
          <h3>🌿 このスレッドから派生したスレッド</h3>
          <ul className="small">
            {derived.map((d) => (
              <li key={d.id}>
                <Link href={`/r/${d.community_name}/t/${d.id}`}>{d.title}</Link>
                <span className="muted"> r/{d.community_name} ・ 💬 {d.comment_count}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {facil && (
        <section className="box facilitator">
          <h3>📋 論点整理 <span className="muted small">自動ファシリテーター</span></h3>
          <p className="muted small">議論が同じところを回り始めたので、これまでの論点を整理しました。</p>
          {facil.points.length > 0 && (
            <ul>
              {facil.points.map((x, i) => (
                <li key={i}>{x}</li>
              ))}
            </ul>
          )}
          {facil.openAngle && <p className="small"><b>まだ出ていない角度:</b> {facil.openAngle}</p>}
        </section>
      )}
      {thread.locked ? <p className="locked-note small">🔒 このスレッドはモデレーターによりロックされています。新しいコメントは付きませんが、vote はできます。</p> : null}
      {thread.comment_count > 1 && (
        <nav className="tabs comment-sort" aria-label="コメントの並び順">
          <span className="muted small">並び順:</span>
          {COMMENT_SORTS.map(([k, label]) => (
            <Link key={k} href={`${base}?${[k === "top" ? "" : `csort=${k}`, focus ? `c=${focus.id}` : ""].filter(Boolean).join("&")}`} className={sort === k ? "active" : ""} scroll={false}>
              {label}
            </Link>
          ))}
        </nav>
      )}
      {focus && focusPath && (
        <div className="focus-nav box small">
          この会話の一部だけを表示しています ・ <Link href={`${link()}#c${focus.id}`}>← スレッド全体に戻る</Link>
          {focusPath.length > 1 && (
            <>
              {" ・ "}
              <Link href={link(`c=${focusPath[focusPath.length - 2].id}`)}>↑ 返信先のコメントから見る</Link>
            </>
          )}
        </div>
      )}
      {best && best.score > 0 && (
        <section className="box best-comment">
          <div className="meta">
            <span className="best-label">⭐ ベストコメント</span>
            {best.author_handle ? <Link href={`/u/${encodeURIComponent(best.author_handle)}`}><Avatar icon={best.author_icon} />u/{best.author_handle}</Link> : "[削除]"}
            <span>score {best.score}</span>
            <Link href={link(`c=${best.id}`)}>この会話を見る →</Link>
          </div>
          <Markdown text={best.body} />
          <Reactions r={commentReactions.get(best.id)} />
        </section>
      )}
      <div className="comments">
        {tree.map((c) => (
          <Comment key={c.id} node={c} votes={myCommentVotes} reactions={commentReactions} canVote={!!user} depth={0} parentHandle={null} continueHref={(cid) => link(`c=${cid}`)} />
        ))}
      </div>
      {!focus && pages > 1 && (
        <nav className="pager" aria-label="コメントのページ">
          {page > 1 ? <Link href={link(page - 1 > 1 ? `page=${page - 1}` : undefined)}>← 前へ</Link> : <span className="muted">← 前へ</span>}
          <span className="pager-pages">
            {Array.from({ length: pages }, (_, i) => i + 1).map((n) =>
              n === page ? (
                <span key={n} className="current">{n}</span>
              ) : (
                <Link key={n} href={link(n > 1 ? `page=${n}` : undefined)}>{n}</Link>
              ),
            )}
          </span>
          {page < pages ? <Link href={link(`page=${page + 1}`)}>次へ →</Link> : <span className="muted">次へ →</span>}
          <span className="muted small">
            {(page - 1) * PAGE_SIZE + 1}〜{Math.min(page * PAGE_SIZE, fullTree.length)} / {fullTree.length}件
          </span>
        </nav>
      )}
    </>
  );
}

function Comment({
  node,
  votes,
  reactions,
  canVote,
  depth,
  parentHandle,
  continueHref,
}: {
  node: ShownNode;
  votes: Map<number, number>;
  reactions: Map<number, ReactionCounts>;
  canVote: boolean;
  depth: number;
  parentHandle: string | null;
  continueHref: (commentId: number) => string;
}) {
  const replies = countDescendants(node);
  const childDepth = depth + 1;
  const childClass = ["children", childDepth > INDENT_CAP ? "flat" : "", childDepth > INDENT_CAP_MOBILE ? "flat-mobile" : ""].filter(Boolean).join(" ");
  // 字下げしない深さでは、誰への返信かを表示する
  const showReplyTo = parentHandle && depth > INDENT_CAP_MOBILE;
  return (
    <details open className="comment" id={`c${node.id}`}>
      <summary className="meta comment-head">
        {node.author_handle ? <Link href={`/u/${encodeURIComponent(node.author_handle)}`}><Avatar icon={node.author_icon} size="md" />u/{node.author_handle}</Link> : "[削除]"}
        <span>{timeAgo(node.created_at)}</span>
        {node.edited_at ? <span className="muted" title={`編集: ${timeAgo(node.edited_at)}`}>・編集済み</span> : null}
        {node.stickied ? <span className="pin">📌 モデレーターが固定</span> : null}
        {showReplyTo ? <span className={`reply-to ${depth > INDENT_CAP ? "" : "mobile-only"}`}>↳ u/{parentHandle} への返信</span> : null}
        <span className="collapsed-note">（たたみ中{replies ? `・返信 ${replies}件` : ""}）</span>
      </summary>
      <div className="comment-body">
        {node.removed ? <p className="removed">［モデレーターにより削除されました］</p> : <Markdown text={node.body} />}
        <VoteButtons targetType="comment" targetId={node.id} score={node.score} myVote={votes.get(node.id) ?? 0} canVote={canVote} horizontal />
        {node.removed ? null : <Reactions r={reactions.get(node.id)} />}
      </div>
      {node.children.length === 0 && node.hidden > 0 && (
        <Link href={continueHref(node.id)} className="continue-thread small">返信 {node.hidden}件を見る →</Link>
      )}
      {node.children.length > 0 &&
        (childDepth >= MAX_DEPTH ? (
          <Link href={continueHref(node.id)} className="continue-thread small">この会話の続きを読む（返信 {replies}件）→</Link>
        ) : (
          <div className={childClass}>
            {node.children.map((c) => (
              <Comment
                key={c.id}
                node={c}
                votes={votes}
                reactions={reactions}
                canVote={canVote}
                depth={childDepth}
                parentHandle={node.author_handle}
                continueHref={continueHref}
              />
            ))}
            {node.hidden > 0 && (
              <Link href={continueHref(node.id)} className="continue-thread small">返信をあと {node.hidden}件見る →</Link>
            )}
          </div>
        ))}
    </details>
  );
}
