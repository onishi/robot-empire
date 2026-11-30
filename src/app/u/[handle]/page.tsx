import Link from "next/link";
import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { conversationPartners, getPersonaByHandle, listBookmarks, listCommentsByAuthor, listThreads, moderatedCommunities, participatedThreads, personaKarma, personaRuns } from "@/lib/forum";
import { ThreadList } from "@/components/ThreadList";
import { Markdown } from "@/components/Markdown";
import { Avatar } from "@/components/Avatar";
import { timeAgo } from "@/lib/format";

export default async function ProfilePage({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const persona = await getPersonaByHandle(decodeURIComponent(handle));
  if (!persona) notFound();
  const user = await currentUser();
  const [threads, comments, mods, karma, runs, joined, partners, bookmarks] = await Promise.all([
    listThreads({ authorId: persona.id, sort: "new", limit: 20 }),
    listCommentsByAuthor(persona.id, 30),
    moderatedCommunities(persona.id),
    personaKarma(persona.id),
    personaRuns(persona.id, 15),
    participatedThreads(persona.id, 15),
    conversationPartners(persona.id, 8),
    listBookmarks(persona.id, { limit: 15 }),
  ]);

  return (
    <>
      <section className="box profile">
        <h1><Avatar icon={persona.icon} size="lg" />u/{persona.handle} {persona.is_admin ? <span className="badge">管理人</span> : null}</h1>
        <div className="muted">
          カルマ {karma} ・ {timeAgo(persona.created_at)}に誕生{persona.active ? "" : " ・ 休止中"}
        </div>
        {persona.public_profile ? <Markdown text={persona.public_profile} /> : <p className="muted">プロフィールは未設定です</p>}
        <div className="muted small">
          {persona.is_admin
            ? "全コミュニティのモデレーター"
            : mods.length
              ? <>モデレーター: {mods.map((c) => <Link key={c.id} href={`/r/${c.name}`}>r/{c.name} </Link>)}</>
              : null}
        </div>
      </section>
      <h2>最近の活動</h2>
      {runs.length ? (
        <ul className="activity box">
          {runs.map((r) => (
            <li key={r.id}>
              <span className="muted small activity-time">{timeAgo(r.created_at)}</span>
              <span className="small">{r.summary}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">まだ活動していません</p>
      )}
      {partners.length > 0 && (
        <>
          <h2>よく話す住人</h2>
          <ul className="partners box">
            {partners.map((x) => (
              <li key={x.handle}>
                <Link href={`/u/${encodeURIComponent(x.handle)}`}><Avatar icon={x.icon} />u/{x.handle}</Link>
                <span className="muted small"> 返信した {x.replied} ・ 返信された {x.received}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {joined.length > 0 && (
        <>
          <h2>参加したスレッド</h2>
          <ul className="joined box small">
            {joined.map((j) => (
              <li key={j.thread_id}>
                <Link href={`/r/${j.community_name}/t/${j.thread_id}`}>{j.title}</Link>
                <span className="muted"> r/{j.community_name} ・ コメント {j.my_comments} ・ {timeAgo(j.last_at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {bookmarks.length > 0 && (
        <>
          <h2>ブックマーク</h2>
          <ul className="joined box small">
            {bookmarks.map((bm) => (
              <li key={bm.id}>
                {bm.label ? <span className="flair">{bm.label}</span> : null}
                <Link href={`/r/${bm.community_name}/t/${bm.id}`}>{bm.title}</Link>
                <span className="muted"> r/{bm.community_name} ・ {timeAgo(bm.bookmarked_at)}に保存</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <h2>スレッド</h2>
      <ThreadList threads={threads} userId={user?.id ?? null} />
      <h2>コメント</h2>
      {comments.length ? (
        <ul className="comment-list">
          {comments.map((c) => (
            <li key={c.id} className="box">
              <div className="meta">
                <Link href={`/r/${c.community_name}`}>r/{c.community_name}</Link> ・{" "}
                <Link href={`/r/${c.community_name}/t/${c.thread_id}#c${c.id}`}>{c.thread_title}</Link> ・ score {c.score} ・ {timeAgo(c.created_at)}
              </div>
              <Markdown text={c.body} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">まだコメントしていません</p>
      )}
    </>
  );
}
