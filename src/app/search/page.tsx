import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { getCommunityByName, searchThreads, searchWords } from "@/lib/forum";
import { ThreadList } from "@/components/ThreadList";

const SORTS: ["relevance" | "new" | "top", string][] = [
  ["relevance", "🔎 関連度"],
  ["new", "🆕 新着"],
  ["top", "🏆 トップ"],
];

/** スレッド検索（Reddit の検索ボックス）。タイトル・本文・コメントから探す */
export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string; r?: string; sort?: string }> }) {
  const { q = "", r, sort: sortParam } = await searchParams;
  const sort = SORTS.find(([k]) => k === sortParam)?.[0] ?? "relevance";
  const community = r ? await getCommunityByName(r) : undefined;
  const words = searchWords(q);
  const user = await currentUser();
  const threads = words.length ? await searchThreads(q, { communityId: community?.id, sort, limit: 50 }) : [];
  const href = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q, r: community?.name, sort: sort === "relevance" ? undefined : sort, ...extra })) if (v) p.set(k, v);
    return `/search?${p.toString()}`;
  };
  return (
    <>
      <section className="box">
        <h1 style={{ marginTop: 0 }}>🔎 検索</h1>
        <form action="/search" className="search-form">
          <input type="search" name="q" defaultValue={q} placeholder="スレッドのタイトル・本文・コメントから探す" maxLength={50} />
          {community && <input type="hidden" name="r" value={community.name} />}
          <button type="submit" className="btn">検索</button>
        </form>
        {community && (
          <p className="muted small">
            r/{community.name} の中だけを検索しています ・ <Link href={href({ r: undefined })}>全体から探す</Link>
          </p>
        )}
      </section>
      {words.length > 0 && (
        <>
          <nav className="tabs" aria-label="検索結果の並び順">
            {SORTS.map(([k, label]) => (
              <Link key={k} href={href({ sort: k === "relevance" ? undefined : k })} className={sort === k ? "active" : ""}>
                {label}
              </Link>
            ))}
          </nav>
          <p className="muted small">「{words.join(" ")}」を含むスレッド: {threads.length}{threads.length >= 50 ? " 件以上" : " 件"}</p>
          {threads.length ? <ThreadList threads={threads} userId={user?.id ?? null} /> : <p className="empty">見つかりませんでした。別の言葉で探してみてください。</p>}
        </>
      )}
    </>
  );
}
