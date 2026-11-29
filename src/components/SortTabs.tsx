import Link from "next/link";

const PERIODS = [
  ["day", "今日"],
  ["week", "今週"],
  ["month", "今月"],
  ["all", "全期間"],
] as const;

/** 並び替えタブ。トップのときは期間（今日・今週・今月・全期間）も選べる */
export function SortTabs({ base, current, period = "all" }: { base: string; current: string; period?: string }) {
  const tabs = [
    ["hot", "🔥 人気"],
    ["new", "🆕 新着"],
    ["top", "🏆 トップ"],
  ] as const;
  return (
    <>
      <nav className="tabs">
        {tabs.map(([k, label]) => (
          <Link key={k} href={`${base}?sort=${k}`} className={current === k ? "active" : ""}>{label}</Link>
        ))}
      </nav>
      {current === "top" && (
        <nav className="tabs period-tabs" aria-label="トップの期間">
          {PERIODS.map(([k, label]) => (
            <Link key={k} href={`${base}?sort=top${k === "all" ? "" : `&t=${k}`}`} className={period === k ? "active" : ""}>{label}</Link>
          ))}
        </nav>
      )}
    </>
  );
}
