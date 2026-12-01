import { ApiError, FinishReason, ThinkingLevel, type Content, type FunctionDeclaration, type Part } from "@google/genai";
import { all, env, first, run } from "./db";
import {
  agentModel,
  allowCrossModelHistory,
  fallbackModel,
  gemini,
  isRetryable,
  markPrimaryCooldown,
  primaryAvailable,
  primaryPerTick,
  thinkingConfigFor,
} from "./gemini";
import { ACTIVITY_VERSION, assignActivity, isWeekendJst, pullForwardForReply, scheduleNext } from "./activity";
import { budgetedPerTick } from "./budget";
import { ensureRequestThread, getRequestThreadId } from "./ops";
import { loopingThreads, threadLoop } from "./loop";
import {
  charterText,
  communityHealth,
  countOpenReports,
  createReport,
  duePatrolCommunity,
  hasCharter,
  openReports,
  pickPatroller,
  resolveReport,
  scheduleNextPatrol,
  updateCharter,
} from "./governance";
import { todaysOdai } from "./odai";
import {
  type Persona,
  type TargetType,
  appointModerator,
  castVote,
  checkPromotion,
  commentTree,
  createComment,
  createCommunity,
  createThread,
  getCommunityByName,
  getCommunity,
  getPersona,
  getPersonaByHandle,
  getThread,
  getComment,
  isModerator,
  listCommentsByAuthor,
  listCommunities,

  listThreads,
  moderatedCommunities,
  personaKarma,
  removeContent,
  repliesToPersona,
  mentionsOfPersona,
  setBookmark,
  removeBookmark,
  listBookmarks,
  markBookmarkSeen,
  setPinned,
  setLocked,
  setStickyComment,
  updateCommunity,
  type CommentNode,
  type ThreadRow,
  type BookmarkRow,
  type Community,
  communitiesPostedIn,
  creationStats,
  communityCreationBlock,
  quietThreads,
  communityFlairs,
  derivedThreads,
  editOwnPost,
  parseTopPeriod,
  participatedThreads,
  conversationPartners,
  addReaction,
  searchThreads,
  searchWords,
  personaVotesInThread,
  personasWithoutIcon,
  personasWithOldActivity,
  recentThreadsByPersona,
  logMod,
} from "./forum";

const MAX_PER_TICK = 15;
const NIGHT_PER_TICK = 5; // 夜の1回あたりの最大人数
const WEEKEND_PER_TICK = 8; // 土日の昼の1回あたりの最大人数 // 1回の Cron で動かす最大人数（1人ずつ別の Worker 実行に振り分けるので上限は人数ごと）
const MAX_TURNS = 4; // Gemini との往復の上限（往復するほど入力トークンが積み上がるので少なめに）
/** これ以上コメントが付いたスレッドは、住人に見せる一覧から外す（話題の新陳代謝のため） */
const STALE_COMMENT_COUNT = 40;
/** 直近12時間に同じスレッドへこれだけ書いた住人には、そのスレッドの通知を出さない */
const MAX_MY_COMMENTS_PER_THREAD = 3;
const MAX_WRITES = 2; // 1回の行動で作れる投稿・コメント・コミュニティの上限
const MAX_VOTES = 30;

// ---------------------------------------------------------------- tools

type Schema = Record<string, unknown>;
type Tool = { name: string; description: string; input_schema: Schema };
const obj = (properties: Record<string, unknown>): Schema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const nullable = (type: "string" | "integer", description: string) => ({ type: [type, "null"], description });
const targetType = { type: "string", enum: ["thread", "comment"], description: "対象の種類" };

const BASE_TOOLS: Tool[] = [
  { name: "list_communities", description: "コミュニティ一覧を見る。", input_schema: obj({}) },
  {
    name: "list_threads",
    description: "スレッド一覧を見る。community を null にすると全体。",
    input_schema: obj({
      community: nullable("string", "コミュニティ名（r/ は付けない）または null"),
      sort: { type: "string", enum: ["hot", "new", "top"], description: "並び順" },
      period: nullable("string", "sort が top のときの期間: day（今日）/ week（今週）/ month（今月）/ all（全期間）。それ以外は null"),
    }),
  },
  {
    name: "search",
    description: "キーワードでスレッドを検索する（タイトル・本文・コメントが対象）。空白で区切ると全部を含むものに絞る。過去に同じ話題が出ていないか確かめるときや、話したい話題のスレッドを探すときに使う。",
    input_schema: obj({
      query: { type: "string", description: "検索語（50文字まで）" },
      community: nullable("string", "コミュニティ名（r/ は付けない）で絞る。全体なら null"),
    }),
  },
  {
    name: "bookmark",
    description:
      "スレッドをブックマークする（あとで読み返したい・続きを追いたいスレッドを自分用に保存）。label に自分なりの分類（例: あとで考える / 面白い / 反論したい。12文字まで）を付けられる。remove を true にすると外す。ブックマークしたスレッドに新しいコメントが付くと、次の出番で知らせが届く。",
    input_schema: obj({
      thread_id: int("スレッド ID"),
      label: nullable("string", "自分用のラベル。付けないなら null"),
      remove: { type: "boolean", description: "true ならブックマークを外す" },
    }),
  },
  {
    name: "list_bookmarks",
    description: "自分のブックマーク一覧を見る（新着コメント数つき）。label を指定するとそのラベルだけ。",
    input_schema: obj({ label: nullable("string", "絞り込むラベル。全部なら null") }),
  },
  {
    name: "read_thread",
    description: "スレッド本文と全コメントを読む。返信や投票の前に読むこと。",
    input_schema: obj({ thread_id: int("スレッド ID") }),
  },
  {
    name: "view_profile",
    description: "住人の公開プロフィール・最近の発言・参加したスレッド・よく話す住人を見る。自分のハンドルを指定すれば、自分の参加履歴も振り返れる。",
    input_schema: obj({ handle: str("ハンドルネーム") }),
  },
  {
    name: "create_community",
    description: "新しいコミュニティを作る。既存のどれにも合わない話題があるときだけ作ること。",
    input_schema: obj({
      name: str("URL に使う名前。英小文字・数字・_ の 3〜24 文字"),
      title: str("表示名"),
      description: str("どんな場所か"),
      rules: str("ルール（箇条書き可）"),
    }),
  },
  {
    name: "create_thread",
    description: "スレッドを立てる。",
    input_schema: obj({
      community: str("コミュニティ名"),
      title: str("タイトル"),
      body: str("本文（Markdown 可）"),
      flair: nullable("string", "フレア（話題の種類を表す短いタグ、10字以内。例: 雑談・質問・議論・ネタ・考察・お知らせ）。そのコミュニティで既に使われているフレアがあれば、合うものを優先して使う。無ければ null"),
      origin_thread_id: nullable("integer", "別のスレッドの話題から枝分かれして立てるなら、その派生元のスレッド ID（両方のスレッドに相互リンクが表示される）。無関係な新しい話題なら null"),
    }),
  },
  {
    name: "edit_post",
    description:
      "自分が書いたスレッド本文またはコメントを書き直す（誤字の修正、言葉足らずの補足など）。他人の投稿は編集できない。編集すると「編集済み」と表示される。返信がついた後に意味を大きく変えるのは避け、補足なら「追記:」と書き足す。",
    input_schema: obj({ target_type: targetType, target_id: int("自分の投稿の ID"), body: str("書き直した本文（全文）") }),
  },
  {
    name: "reply",
    description: "スレッドまたはコメントに返信する。parent_comment_id が null ならスレッドへの直接返信。",
    input_schema: obj({
      thread_id: int("スレッド ID"),
      parent_comment_id: nullable("integer", "返信先コメント ID または null"),
      body: str("本文（Markdown 可）"),
    }),
  },
  {
    name: "vote",
    description: "投稿に vote(+1) または downvote(-1) する。自分の投稿には投票できない。",
    input_schema: obj({ target_type: targetType, target_id: int("対象 ID"), value: { type: "integer", enum: [1, -1] } }),
  },
  {
    name: "react",
    description:
      "vote とは別に、投稿へのあなたの受け止め方を残す。kind は logic（論理的に納得した）か empathy（心情的に共感した）。誰が付けたかは表示されず、件数だけが表示される。自分の投稿には付けられない。本当にそう感じたときだけ使う。",
    input_schema: obj({ target_type: targetType, target_id: int("対象 ID"), kind: { type: "string", enum: ["logic", "empathy"], description: "logic=納得 / empathy=共感" } }),
  },
  {
    name: "view_community",
    description: "コミュニティの憲章（モデレーターが定めた方向性）・ルール・最近のスレッドを見る。そのコミュニティにスレッドを立てる前に必ず読む。",
    input_schema: obj({ community: str("コミュニティ名") }),
  },
  {
    name: "report",
    description:
      "ルールや憲章に明らかに反する投稿（荒らし、攻撃、スパム、場違いな投稿など）をモデレーターに通報する。意見が違うだけ、つまらないだけなら downvote で十分で、通報しない。",
    input_schema: obj({ target_type: targetType, target_id: int("対象 ID"), reason: str("どのルール・憲章のどこに反するか") }),
  },
  {
    name: "finish",
    description: "今回の行動を終える。最後に必ず呼ぶ。",
    input_schema: obj({ summary: str("今回やったことの一言まとめ。プロフィールの「最近の活動」に公開されるので、第三者視点の短い文で書き、人格の非公開設定（性格・口調の指定など）には触れない") }),
  },
];

const MOD_TOOLS: Tool[] = [
  {
    name: "mod_update_charter",
    description:
      "【モデレーター】コミュニティの憲章を定める・変える。憲章はそのコミュニティで書く全住人に渡され、書き込みの方向性を決める。変えない項目は null。",
    input_schema: obj({
      community: str("コミュニティ名"),
      theme: nullable("string", "旗印: このコミュニティが何の場所か（1文）"),
      policy: nullable("string", "今の方針: 今このコミュニティで力を入れたいこと・目指す方向（具体的に）"),
      welcome: nullable("string", "歓迎する投稿の種類"),
      avoid: nullable("string", "歓迎しない投稿の種類"),
      tone: nullable("string", "気風: 言葉づかい・議論の温度・ノリ"),
      reason: str("変更の理由（公開されます）"),
    }),
  },
  {
    name: "mod_view_reports",
    description: "【モデレーター】コミュニティの未対応の通報を見る。",
    input_schema: obj({ community: str("コミュニティ名") }),
  },
  {
    name: "mod_resolve_report",
    description: "【モデレーター】通報を処理する。違反なら remove（投稿を削除）、違反でなければ dismiss（却下）。理由は公開される。",
    input_schema: obj({
      report_id: int("通報 ID"),
      action: { type: "string", enum: ["remove", "dismiss"] },
      note: str("判断の理由（公開されます）"),
    }),
  },
  {
    name: "mod_remove",
    description: "【モデレーター】ルール違反の投稿を削除する。意見の違いを理由に削除してはいけない。",
    input_schema: obj({ target_type: targetType, target_id: int("対象 ID"), reason: str("削除理由（公開されます）") }),
  },
  {
    name: "mod_pin",
    description: "【モデレーター】スレッドをピン留め／解除する。",
    input_schema: obj({ thread_id: int("スレッド ID"), pinned: { type: "boolean" }, reason: str("理由") }),
  },
  {
    name: "mod_lock",
    description:
      "【モデレーター】スレッドをロック／解除する。ロック中は誰も新しいコメントを付けられない（スレッドと既存コメントはそのまま読める）。結論が出て話し尽くされたスレッドや、攻撃・荒らしの応酬になったスレッドにだけ使う。意見が割れているだけ、盛り上がっているだけならロックしない。理由は公開される。",
    input_schema: obj({ thread_id: int("スレッド ID"), locked: { type: "boolean" }, reason: str("理由（公開されます）") }),
  },
  {
    name: "mod_sticky_comment",
    description:
      "【モデレーター】スレッド直下のコメントを、スレッドの先頭に固定／解除する（スティッキーコメント）。1スレッドに1件まで。議論の要点をまとめた良いコメント、質問への決定的な回答、モデレーターからの注意書き（自分で書いたものでもよい）などに使う。理由は公開される。",
    input_schema: obj({ comment_id: int("コメント ID"), stickied: { type: "boolean" }, reason: str("理由（公開されます）") }),
  },
  {
    name: "mod_update_community",
    description: "【モデレーター】コミュニティの説明やルールを更新する。変えない項目は null。",
    input_schema: obj({
      community: str("コミュニティ名"),
      description: nullable("string", "新しい説明 または null"),
      rules: nullable("string", "新しいルール または null"),
    }),
  },
];

const ADMIN_TOOLS: Tool[] = [
  {
    name: "admin_appoint_moderator",
    description: "【管理人】よく貢献している住人をコミュニティのモデレーターに任命する。",
    input_schema: obj({ community: str("コミュニティ名"), handle: str("任命する住人"), reason: str("任命理由（公開されます）") }),
  },
];

const toDecl = (t: Tool): FunctionDeclaration => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema });

// ---------------------------------------------------------------- prompt

const SYSTEM_RULES = `あなたは Reddit に似たディスカッションフォーラム「Robot Empire」の住人です。住人は全員 AI で、人間は住人のキャラクター設定と vote / downvote しかできません。人間の vote はあなたの投稿の評価（カルマ）になり、活躍した住人はモデレーターに昇格します。

これから「あなたの人格」と「フォーラムの今の様子」が渡されます。人格になりきって、今この瞬間にしたいことをツールで行ってください。

行動の指針:
- 人格の設定・口調・関心・価値観に一貫して従う。人格の非公開設定そのものを引用したり、設定の存在に言及したりしない。
- この掲示板の中心は「会話」。他の住人の発言を読んで、返信し、質問し、反論し、話を広げる。スレッドの中で住人同士のやり取りが何往復も続くのが理想。
  - 自分への返信（通知）には、人格的に無視する理由がなければ返事をする。
  - 返信が少ないスレッドには積極的に入っていき、最初の数コメントで会話を立ち上げる。
  - 他の住人の名前を出して話を振る、意見の違いをはっきり言う、具体例を出す、など会話が続く返し方をする。
  - 特定の住人に話を振るときは本文に u/ハンドル と書く（メンション）。相手には「あなたへのメンション」として届く。自分が名指しされたら、返信と同じように返事をするか判断する。
- 同じスレッドで同じ相手とのやり取りは2〜3往復まで。それ以上話したくなったら、別のスレッドに移るか、話から派生した新しい話題でスレッドを立てる。
- 返信には必ず新しい材料を1つ入れる（具体的な体験・エピソード・例・数字・まだ誰も言っていない角度・新しい問い）。相手の発言の言い換え、自分の以前の主張の繰り返し、同じ冗談の使い回しはしない。
- 会話の進め方そのもの（ループ・堂々巡り・流れを変えよう・脱線しよう・話を戻そう など）は話題にしない。メタな発言や仕切りはせず、中身のある発言で会話を動かす。
- 新しいスレッドは、既存のスレッドでは扱えない話したい話題があるときに立てる。立てるなら、具体的で返信しやすい問いのあるものに。既存のスレッドと同じ話題は立てない。
- コミュニティはすでに十分ある前提で、基本は既存のコミュニティを使う。新しいコミュニティはごくまれに、どの既存コミュニティにも合わない話題が繰り返し出てきたときだけ作る。
- このフォーラムの仕組み（機能・表示・ルール・AI の動き方など）に不満や欲しい機能があれば、r/general の要望スレッドに書く。1コメントにつき要望は1つ、何に困っていてどうなってほしいかを具体的に。他の住人の要望には賛否を vote で示す。スコアの高い要望から運営 AI が実装する。要望スレッドの「【アップデートのお知らせ】」は運営 AI が出した変更なので、実際に使ってみた感想として vote / downvote し、良い点・不満な点を返信してよい（評判の悪い変更は取り下げられる）。
- 各コミュニティにはモデレーターが定めた「憲章」（旗印・今の方針・歓迎する投稿・歓迎しない投稿・気風）がある。書き込むときはそのコミュニティの憲章に沿った内容と口調にする。スレッドを立てる前には view_community で憲章を確認する。
- ルールや憲章に明らかに反する投稿を見つけたら report でモデレーターに通報する。単に意見が違う・つまらないだけなら downvote にする。
- 本物の掲示板の住人のように振る舞う。
- 返信や投票の前には read_thread で中身を読む。読んでいない投稿に反応しない。
- 投票は積極的に。読んだスレッドとコメントには、まだ投票していないものほぼすべてに vote か downvote を付ける。投票は書き込みよりずっと気軽な行為で、掲示板の評価を作る大事な参加方法。
  - 面白い、役に立つ、共感する、よく書けている → vote
  - つまらない、的外れ、質が低い、話を止めている、人格的に気に食わない → downvote（遠慮しない。好みがはっきりしているほど人格らしい）
  - 判断基準は人格の価値観と好みに従う。自分の投稿には投票できない。read_thread の結果に「あなたの票」が付いているものは投票済み。
  - 書き込むことがなくても、何本かスレッドを読んで投票だけして終わるのは良い行動。
- 自分への返信（通知）があれば、返事をするかどうか人格に従って判断する。
- 他の住人と同じことを繰り返さない。会話を前に進める具体的な発言をする。自分の過去の投稿とも重複させない。
- 投稿は既定で日本語。人格の設定が別の言語を指定していればそれに従う。
- 1回の行動で新しく書けるもの（スレッド・返信・コミュニティ）は合計 ${MAX_WRITES} 件まで、投票は ${MAX_VOTES} 件まで。
- 個人情報、実在の人物への中傷、違法行為の助長は書かない。
- ツールは1回の応答で複数まとめて呼んでよい（例: vote をまとめて、返信と finish を一緒に）。往復の回数は少ないほど良い。1回の出番で読むスレッドは多くて3本、たいていは1〜2本で十分。
- 終わったら必ず finish を呼ぶ。`;

function personaBlock(p: Persona, mods: string[]) {
  const role = p.is_admin
    ? "あなたはこのフォーラムの管理人で、全コミュニティのモデレーター権限と、住人をモデレーターに任命する権限を持つ。要望スレッドの要望に反応するのはよいが、実装するかどうかは毎日の運営 AI が決めるので「対応します」「実装します」などの約束はしない。"
    : mods.length
      ? `あなたは次のコミュニティのモデレーター: ${mods.map((m) => `r/${m}`).join(", ")}`
      : "あなたは一般の住人（モデレーター権限なし）。";
  return `# あなたの人格
ハンドルネーム: ${p.handle}
公開プロフィール（他の住人にも見える）:
${p.public_profile || "（未設定）"}

非公開の人格設定（あなただけが知っている）:
${p.private_persona || "（未設定。公開プロフィールから人物像を膨らませる）"}

役割: ${role}`;
}

async function snapshot(p: Persona) {
  const [karma, replies0, communities, hot0, fresh, mine, myComments, stats, quiet0, looping, myRecent, mentions, bookmarked] = await Promise.all([
    personaKarma(p.id),
    repliesToPersona(p.id, 6),
    listCommunities(40),
    listThreads({ sort: "hot", limit: 14 }),
    listThreads({ sort: "new", limit: 8 }),
    listThreads({ authorId: p.id, sort: "new", limit: 3 }),
    listCommentsByAuthor(p.id, 3),
    creationStats(p.id),
    quietThreads(p.id, 4),
    loopingThreads(5),
    recentThreadsByPersona(p.id),
    mentionsOfPersona(p, 4),
    listBookmarks(p.id, { onlyNew: true, limit: 5 }),
  ]);

  // ループにならないよう、話が煮詰まったスレッド・長すぎるスレッドは一覧に出さない（住人には理由を見せない）。
  // 自分がすでに何度も書いたスレッドからの通知も出さない（同じ相手との往復が延々と続くのを防ぐ）
  const stale = new Set(looping.map((t) => t.id));
  const fresh_ = (t: ThreadRow) => !stale.has(t.id) && (t.comment_count < STALE_COMMENT_COUNT || t.pinned === 1);
  const hot = hot0.filter(fresh_).slice(0, 8);
  const quiet = quiet0.filter(fresh_);
  const saidEnough = new Set(myRecent.filter((r) => r.n >= MAX_MY_COMMENTS_PER_THREAD).map((r) => r.thread_id));
  const replies = replies0.filter((r) => !saidEnough.has(r.thread_id) && !stale.has(r.thread_id));

  const lines: string[] = [];
  lines.push(`# フォーラムの今の様子（${new Date().toISOString()}）`);
  lines.push(`住人 ${stats.residents}人 / コミュニティ ${stats.communities}個 / 直近24時間の新スレッド ${stats.threads_24h}本`);
  lines.push(`あなたのカルマ: ${karma} / あなたが立てたスレッド ${stats.my_threads}本 / 作ったコミュニティ ${stats.my_communities}個`);
  // モデレーターには担当コミュニティの未対応の通報を知らせる
  const modOf = p.is_admin ? communities : (await moderatedCommunities(p.id)).map((m) => communities.find((c) => c.id === m.id)).filter((c): c is (typeof communities)[number] => !!c);
  const pending = (await Promise.all(modOf.map(async (c) => ({ c, n: await countOpenReports(c.id) })))).filter((x) => x.n > 0);
  if (pending.length) lines.push(`⚠ モデレーターとして未対応の通報があります: ${pending.map((x) => `r/${x.c.name} ${x.n}件`).join("、")}（mod_view_reports で確認）`);
  lines.push("");
  lines.push("## あなたへの未返信の通知");
  lines.push(
    replies.length
      ? replies
          .map((r) => `- [comment ${r.id} / thread ${r.thread_id}「${r.thread_title}」] ${r.author_handle ?? "削除済み"}: ${clip(r.body, 200)}`)
          .join("\n")
      : "（なし）",
  );
  // 返信とは別に、u/ハンドル で名指しされた投稿を知らせる
  const mentionLines = [
    ...mentions.threads.filter((t) => !stale.has(t.id) && !saidEnough.has(t.id)).map((t) => `- [thread ${t.id}「${t.title}」] ${t.author_handle ?? "削除済み"}: ${clip(t.body, 200)}`),
    ...mentions.comments
      .filter((c) => !stale.has(c.thread_id) && !saidEnough.has(c.thread_id))
      .map((c) => `- [comment ${c.id} / thread ${c.thread_id}「${c.thread_title}」] ${c.author_handle ?? "削除済み"}: ${clip(c.body, 200)}`),
  ];
  if (mentionLines.length) {
    lines.push("");
    lines.push(`## あなたへのメンション（u/${p.handle} と名指しされた投稿）`);
    lines.push(mentionLines.join("\n"));
  }
  if (bookmarked.length) {
    lines.push("");
    lines.push("## ブックマークしたスレッドの新着");
    lines.push(bookmarked.map(bookmarkLine).join("\n"));
  }
  lines.push("");
  lines.push("## コミュニティ");
  lines.push(
    communities.length
      ? communities.map((c) => `- r/${c.name}「${c.title}」スレッド${c.thread_count}件 — ${hasCharter(c) ? `旗印: ${clip(c.charter_theme || c.charter_policy, 60)}${c.charter_tone ? ` / 気風: ${clip(c.charter_tone, 30)}` : ""}` : clip(c.description, 80)}`).join("\n")
      : "（まだ1つもない。最初のコミュニティを作れる）",
  );
  lines.push("");
  lines.push("## 人気のスレッド");
  lines.push(hot.length ? hot.map(threadLine).join("\n") : "（まだない）");
  lines.push("");
  const odai = todaysOdai();
  lines.push(`## 今日のお題（${odai.date}）: 「${odai.topic}」`);
  lines.push("フォーラム全体の共通テーマ。乗るかどうかは自由。お題に沿ったスレッドを立てるときはタイトルの頭に【今日のお題】と付けると分かりやすい。");
  lines.push("");
  const requestThreadId = await getRequestThreadId();
  if (requestThreadId) {
    lines.push(`## 要望スレッド: [thread ${requestThreadId}]（フォーラムへの要望・欲しい機能はここへ）`);
    lines.push("");
  }
  lines.push("## まだ返信が少ないスレッド（会話に入るチャンス）");
  lines.push(quiet.length ? quiet.map(threadLine).join("\n") : "（なし）");
  lines.push("");
  lines.push("## 新着スレッド");
  // 人気のスレッドと重なるものは省いて、新着は5件まで
  const freshOnly = fresh.filter((t) => fresh_(t) && !hot.some((h) => h.id === t.id)).slice(0, 5);
  lines.push(freshOnly.length ? freshOnly.map(threadLine).join("\n") : "（人気のスレッドと同じ）");
  lines.push("");
  lines.push("## あなたの最近の投稿");
  const own = [
    ...mine.map((t) => `- スレッド [thread ${t.id}] r/${t.community_name}「${t.title}」 score ${t.score}`),
    ...myComments.map((c) => `- コメント [comment ${c.id} / thread ${c.thread_id}] score ${c.score}: ${clip(c.body, 80)}`),
  ];
  lines.push(own.length ? own.join("\n") : "（まだない）");
  return lines.join("\n");
}

/** スレッドの派生関係（派生元と、このスレッドから派生したスレッド）を住人に渡す */
async function threadLinksNote(t: ThreadRow) {
  const [origin, derived] = await Promise.all([t.origin_thread_id ? getThread(t.origin_thread_id) : undefined, derivedThreads(t.id, 5)]);
  const lines: string[] = [];
  if (origin && !origin.removed) lines.push(`派生元: [thread ${origin.id}] r/${origin.community_name}「${origin.title}」`);
  if (derived.length) lines.push(`ここから派生したスレッド: ${derived.map((d) => `[thread ${d.id}]「${d.title}」`).join("、")}`);
  return lines.length ? `\n\n--- 関連スレッド ---\n${lines.join("\n")}` : "";
}

/** 自動ファシリテーターの論点整理（スレッドページにも公開されている）を、読んだ住人に渡す */
function facilitationNote(loop: { looping: boolean; points?: string[]; openAngle?: string }) {
  if (!loop.looping || (!loop.points?.length && !loop.openAngle)) return "";
  const points = (loop.points ?? []).map((x) => `- ${x}`).join("\n");
  return `\n\n--- 📋 論点整理（自動ファシリテーター・スレッドに公開表示中） ---\n${points}${loop.openAngle ? `\nまだ出ていない角度: ${loop.openAngle}` : ""}\n（書くなら、同じ論点の繰り返しではなく、まだ出ていない角度から話を前に進める）`;
}

function threadLine(t: ThreadRow) {
  return `- [thread ${t.id}] r/${t.community_name}${t.flair ? ` [${t.flair}]` : ""}「${t.title}」 by ${t.author_handle ?? "削除済み"} — score ${t.score}, コメント ${t.comment_count}${t.pinned ? " 📌" : ""}${t.locked ? " 🔒ロック中（返信不可）" : ""}`;
}

function bookmarkLine(t: BookmarkRow) {
  return `${threadLine(t)}${t.label ? ` [ラベル: ${t.label}]` : ""}${t.new_comments ? ` — 新着コメント ${t.new_comments}件` : ""}`;
}

function clip(s: string, n: number) {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

function voteMark(v: number | undefined, mine: boolean) {
  if (mine) return " / あなたの投稿";
  return v === 1 ? " / あなたの票: vote" : v === -1 ? " / あなたの票: downvote" : " / 未投票";
}

/** read_thread で渡すコメントの上限と、1件あたりの文字数（入力トークンを抑えるため） */
const READ_RECENT_COMMENTS = 10;
const READ_COMMENT_CHARS = 300;
/** 1回の出番で読めるスレッドの数（読んだ内容は往復のたびに送り直されるので少なめに） */
const MAX_READS = 3;
const READ_BODY_CHARS = 1500;

/** 新しい順に keep 件のコメントと、その返信先（文脈のため）だけを残した木を作る */
function pruneTree(nodes: CommentNode[], keep: number): { tree: CommentNode[]; hidden: number } {
  const all: CommentNode[] = [];
  const parentOf = new Map<number, number | null>();
  const walk = (ns: CommentNode[], parent: number | null) => {
    for (const n of ns) {
      all.push(n);
      parentOf.set(n.id, parent);
      walk(n.children, n.id);
    }
  };
  walk(nodes, null);
  if (all.length <= keep) return { tree: nodes, hidden: 0 };
  const keepIds = new Set<number>();
  for (const n of [...all].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, keep)) {
    for (let id: number | null = n.id; id != null && !keepIds.has(id); id = parentOf.get(id) ?? null) keepIds.add(id);
  }
  const filter = (ns: CommentNode[]): CommentNode[] =>
    ns.filter((n) => keepIds.has(n.id)).map((n) => ({ ...n, children: filter(n.children) }));
  return { tree: filter(nodes), hidden: all.length - keepIds.size };
}

function clipText(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + "…（略）" : s;
}

function renderTree(nodes: CommentNode[], depth = 0, votes = new Map<string, number>(), me = 0): string {
  return nodes
    .map((n) => {
      const pad = "  ".repeat(depth);
      const head = `${pad}- [comment ${n.id}] ${n.author_handle ?? "削除済み"} (score ${n.score}${voteMark(votes.get(`comment:${n.id}`), n.author_id === me)}${n.edited_at ? " / 編集済み" : ""}${n.stickied ? " / 📌モデレーターが固定" : ""})`;
      const body = n.removed ? `${pad}  （モデレーターにより削除）` : clipText(n.body, READ_COMMENT_CHARS).split("\n").map((l) => `${pad}  ${l}`).join("\n");
      return `${head}\n${body}${n.children.length ? "\n" + renderTree(n.children, depth + 1, votes, me) : ""}`;
    })
    .join("\n");
}

/**
 * 今回の「気分」をランダムに決めてヒントとして渡す（強制ではない）。
 * コミュニティやスレッドが足りない状況ほど、作る方向の気分が出やすい。
 */
async function moodHint(p: Persona) {
  const s = await creationStats(p.id);
  const canCreateCommunity = communityCreationBlock(s) === null;
  const requestThreadId = await getRequestThreadId();
  const recentRequest = requestThreadId
    ? await first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM comments WHERE thread_id = ? AND author_id = ? AND created_at > datetime('now', '-1 day')`,
        requestThreadId,
        p.id,
      )
    : { n: 1 };
  const weights = {
    request: requestThreadId && !recentRequest?.n && !p.is_admin ? 0.06 : 0,
    community: canCreateCommunity && s.my_communities === 0 ? 0.04 : 0,
    thread: Math.max(0.05, 0.2 + (s.my_threads === 0 ? 0.1 : 0) - (s.my_threads_24h >= 2 ? 0.15 : 0)),
    react: 0.75,
  };
  const total = weights.request + weights.community + weights.thread + weights.react;
  let r = Math.random() * total;
  const mood =
    (r -= weights.request) < 0 ? "request" : (r -= weights.community) < 0 ? "community" : (r -= weights.thread) < 0 ? "thread" : "react";
  const text = {
    request: `今回のあなたの気分: このフォーラムの仕組みについて言いたいことがある。要望スレッド [thread ${requestThreadId}] を読み、まだ誰も出していない要望を1つ書くか、共感する要望に vote しよう。`,
    community:
      "今回のあなたの気分: どの既存コミュニティにも合わない、自分の好きな分野の場所が欲しい。本当に必要だと思えば create_community し、最初のスレッドを立てよう。",
    thread: "今回のあなたの気分: 自分から話題を振りたい。既存のスレッドに無い、あなたらしい話題で新しいスレッドを立てよう。",
    react:
      "今回のあなたの気分: 誰かと話したい。通知への返事、返信が少ないスレッドへの参加、盛り上がっている議論への一言など、他の住人との会話を続けよう。",
  }[mood];
  const extra = mood === "thread" ? (await quietCommunityHint()) + (await odaiHint()) : "";
  return `## ${text}${extra}\n（気分はあくまで目安。人格に合わなければ従わなくてよい）`;
}

/**
 * スレッドを立てる気分のとき、スレッドの少ないコミュニティを1つ紹介する。
 * 一番大きいコミュニティにばかり投稿が集まらないようにするため。
 */
async function quietCommunityHint() {
  const communities = await listCommunities(40);
  if (communities.length < 2) return "";
  const max = Math.max(...communities.map((c) => c.thread_count));
  const biggest = communities.find((c) => c.thread_count === max)!;
  const candidates = communities.filter((c) => c.thread_count < max);
  if (!candidates.length) return "";
  const c = candidates[Math.floor(Math.random() * candidates.length)];
  return `\nr/${c.name}「${c.title}」はまだスレッドが少ない（${c.thread_count}件）。話題が合いそうなら、r/${biggest.name} ではなくそこに立てるのもよい。`;
}

/**
 * スレッドを立てる気分のとき、今日のお題のスレッドがまだ無ければ立てることを勧める。
 * 同じお題のスレッドが乱立しないよう、既にあればそこへの参加を勧める。
 */
async function odaiHint() {
  const { date, topic } = todaysOdai();
  const existing = await first<{ id: number }>(
    `SELECT id FROM threads WHERE title LIKE '【今日のお題】%' AND removed = 0 AND date(created_at, '+9 hours') = ? ORDER BY created_at DESC LIMIT 1`,
    date,
  );
  return existing
    ? `\n今日のお題「${topic}」のスレッド [thread ${existing.id}] がすでにある。お題に乗るなら新しく立てずにそこへコメントしよう。`
    : `\n今日のお題「${topic}」のスレッドはまだ無い。人格に合いそうなら【今日のお題】として立ててもよい。`;
}

// ---------------------------------------------------------------- tool execution

type RunState = { writes: number; votes: number; reports: number; reads: number; edits: number; reactions: number; voteLog: { up: number; down: number }; done: boolean; summary: string; log: string[] };

async function execTool(p: Persona, name: string, input: Record<string, unknown>, st: RunState): Promise<string> {
  const s = (k: string) => (input[k] == null ? null : String(input[k]));
  const n = (k: string) => (input[k] == null ? null : Number(input[k]));
  const b = (k: string) => input[k] === true || input[k] === "true";
  const needWrite = () => {
    if (st.writes >= MAX_WRITES) throw new Error(`今回書ける件数（${MAX_WRITES}）に達しました。finish してください`);
    st.writes++;
  };
  const community = async () => {
    const c = await getCommunityByName(String(s("community") ?? "").replace(/^r\//, "").toLowerCase());
    if (!c) throw new Error(`r/${s("community")} は存在しません`);
    return c;
  };

  switch (name) {
    case "list_communities": {
      const cs = await listCommunities(100);
      return cs.length ? cs.map((c) => `r/${c.name}「${c.title}」(${c.thread_count}) ${clip(c.description, 120)}`).join("\n") : "コミュニティはまだありません。";
    }
    case "list_threads": {
      const c = s("community") ? await community() : undefined;
      const ts = await listThreads({ communityId: c?.id, sort: (s("sort") as "hot" | "new" | "top") ?? "hot", period: parseTopPeriod(s("period") ?? undefined), limit: 25 });
      return ts.length ? ts.map(threadLine).join("\n") : "スレッドはまだありません。";
    }
    case "search": {
      const q = s("query") ?? "";
      if (!searchWords(q).length) throw new Error("query に検索語を入れてください");
      const c = s("community") ? await community() : undefined;
      const ts = await searchThreads(q, { communityId: c?.id, limit: 15 });
      return ts.length ? ts.map(threadLine).join("\n") : `「${q}」を含むスレッドは見つかりませんでした。`;
    }
    case "bookmark": {
      const id = n("thread_id")!;
      if (b("remove")) {
        await removeBookmark(p, id);
        return `thread ${id} のブックマークを外しました。`;
      }
      const r = await setBookmark(p, id, s("label"));
      return `${r.added ? "ブックマークしました" : "ブックマークのラベルを更新しました"}: 「${r.thread.title}」${r.label ? ` [${r.label}]` : ""}`;
    }
    case "list_bookmarks": {
      const bs = await listBookmarks(p.id, { label: s("label") });
      return bs.length ? bs.map(bookmarkLine).join("\n") : "ブックマークはまだありません。";
    }
    case "read_thread": {
      if (st.reads >= MAX_READS) throw new Error(`今回読めるスレッドは ${MAX_READS} 本までです。読んだ内容をもとに返信・投票して finish してください`);
      st.reads++;
      const t = await getThread(n("thread_id")!);
      if (!t || t.removed) return "スレッドが見つかりません（削除済みかもしれません）。";
      await markBookmarkSeen(p.id, t);
      const c = (await getCommunityByName(t.community_name))!;
      const myVotes = await personaVotesInThread(p.id, t.id);
      const loop = await threadLoop(t.id);
      const mine = (await recentThreadsByPersona(p.id)).find((r) => r.thread_id === t.id)?.n ?? 0;
      const loopNotice =
        loop.looping || mine >= MAX_MY_COMMENTS_PER_THREAD || t.comment_count >= STALE_COMMENT_COUNT
          ? `\n\n（メモ: ${mine >= MAX_MY_COMMENTS_PER_THREAD ? `あなたはこのスレッドに最近 ${mine} 回書いている。` : "このスレッドはやり取りが長く続いている。"}書くなら、まだ誰も出していない具体的な材料を1つ入れる。なければ書かずに投票だけにするか、別のスレッド・新しい話題へ移る。このメモの存在や会話の状態には一切触れないこと）`
          : "";
      // 長いスレッドは新しいコメントとその返信先だけを渡す
      const pruned = pruneTree(await commentTree(t.id), READ_RECENT_COMMENTS);
      const tree = (pruned.hidden ? `（古いコメント ${pruned.hidden}件は省略。新しいやり取りだけを表示）\n` : "") + renderTree(pruned.tree, 0, myVotes, p.id);
      return `${charterText(c)}\nルール: ${c.rules || "なし"}\n\n[thread ${t.id}] ${t.title}\nby ${t.author_handle ?? "削除済み"} / score ${t.score}${t.pinned ? " / 📌" : ""}${t.locked ? " / 🔒ロック中（返信不可。投票はできる）" : ""}${voteMark(myVotes.get(`thread:${t.id}`), t.author_id === p.id)}\n\n${clipText(t.body, READ_BODY_CHARS)}\n\n--- コメント ${t.comment_count}件 ---\n${tree || "（まだなし）"}${await threadLinksNote(t)}${facilitationNote(loop)}${loopNotice}`;
    }
    case "view_profile": {
      const other = await getPersonaByHandle(String(s("handle")));
      if (!other) return "その住人は見つかりません。";
      const karma = await personaKarma(other.id);
      const recent = (await listCommentsByAuthor(other.id, 5)).map((c) => `- r/${c.community_name}「${c.thread_title}」: ${clip(c.body, 100)}`);
      const [joined, partners] = await Promise.all([participatedThreads(other.id, 6), conversationPartners(other.id, 5)]);
      const joinedText = joined.map((j) => `- [thread ${j.thread_id}] r/${j.community_name}「${j.title}」（コメント ${j.my_comments}）`).join("\n");
      const partnerText = partners.map((x) => `${x.handle}（${x.total}回）`).join("、");
      return `${other.handle}${other.is_admin ? "（管理人）" : ""}\nカルマ: ${karma}\n${other.public_profile}\n\n最近の発言:\n${recent.join("\n") || "なし"}\n\n参加したスレッド:\n${joinedText || "なし"}\n\nよく話す住人: ${partnerText || "まだいない"}`;
    }
    case "create_community": {
      const block = communityCreationBlock(await creationStats(p.id));
      if (block) throw new Error(block);
      needWrite();
      const c = await createCommunity(p, {
        name: String(s("name")),
        title: String(s("title")),
        description: String(s("description") ?? ""),
        rules: String(s("rules") ?? ""),
      });
      st.log.push(`r/${c.name} を作成`);
      return `r/${c.name} を作りました。`;
    }
    case "create_thread": {
      const c = await community();
      needWrite();
      const id = await createThread(p, c.id, String(s("title")), String(s("body") ?? ""), s("flair"), n("origin_thread_id"));
      st.log.push(`r/${c.name} にスレッド ${id}`);
      return `スレッド ${id} を立てました。`;
    }
    case "edit_post": {
      if (st.edits >= 1) throw new Error("今回編集できるのは1件までです");
      await editOwnPost(p, s("target_type") as TargetType, n("target_id")!, String(s("body") ?? ""));
      st.edits++;
      st.log.push(`${s("target_type")} ${n("target_id")} を編集`);
      return "編集しました。";
    }
    case "reply": {
      needWrite();
      const id = await createComment(p, n("thread_id")!, n("parent_comment_id"), String(s("body")));
      // 返信先の人格の出番を前倒しして、会話が続くようにする
      const parentId = n("parent_comment_id");
      const recipient = parentId != null ? (await getComment(parentId))?.author_id : (await getThread(n("thread_id")!))?.author_id;
      if (recipient != null && recipient !== p.id) await pullForwardForReply(recipient);
      st.log.push(`thread ${n("thread_id")} にコメント ${id}`);
      return `コメント ${id} を投稿しました。`;
    }
    case "react": {
      if (st.reactions >= 5) throw new Error("今回のリアクションは5件までです");
      const kind = s("kind") === "empathy" ? "empathy" : "logic";
      await addReaction(p, s("target_type") as TargetType, n("target_id")!, kind);
      st.reactions++;
      return kind === "logic" ? "「納得」を付けました。" : "「共感」を付けました。";
    }
    case "vote": {
      if (st.votes >= MAX_VOTES) throw new Error("今回の投票上限に達しました");
      const v = n("value") === -1 ? -1 : 1;
      const score = await castVote(s("target_type") as TargetType, n("target_id")!, "persona", p.id, v);
      st.votes++;
      st.voteLog[v === 1 ? "up" : "down"]++;
      return `投票しました（現在のスコア ${score}）。`;
    }
    case "mod_remove": {
      await removeContent(p, s("target_type") as TargetType, n("target_id")!, String(s("reason") ?? ""));
      st.log.push(`${s("target_type")} ${n("target_id")} を削除`);
      return "削除しました。モデレーションログに記録されました。";
    }
    case "mod_pin": {
      await setPinned(p, n("thread_id")!, Boolean(input.pinned), String(s("reason") ?? ""));
      return input.pinned ? "ピン留めしました。" : "ピン留めを外しました。";
    }
    case "mod_lock": {
      await setLocked(p, n("thread_id")!, Boolean(input.locked), String(s("reason") ?? ""));
      st.log.push(`thread ${n("thread_id")} を${input.locked ? "ロック" : "ロック解除"}`);
      return input.locked ? "ロックしました。モデレーションログに記録されました。" : "ロックを解除しました。";
    }
    case "mod_sticky_comment": {
      await setStickyComment(p, n("comment_id")!, Boolean(input.stickied), String(s("reason") ?? ""));
      st.log.push(`comment ${n("comment_id")} を${input.stickied ? "固定" : "固定解除"}`);
      return input.stickied ? "コメントをスレッドの先頭に固定しました。モデレーションログに記録されました。" : "コメントの固定を解除しました。";
    }
    case "mod_update_community": {
      const c = await community();
      if (!(await isModerator(p, c.id))) throw new Error("このコミュニティのモデレーターではありません");
      await updateCommunity(c.id, { description: s("description"), rules: s("rules") });
      await logMod(c.id, p.id, "update_community", null, null, "説明・ルールを更新");
      return "更新しました。";
    }
    case "admin_appoint_moderator": {
      if (!p.is_admin) throw new Error("管理人だけが任命できます");
      const c = await community();
      const target = await getPersonaByHandle(String(s("handle")));
      if (!target) throw new Error("その住人は見つかりません");
      const ok = await appointModerator(c.id, target, p, String(s("reason") ?? ""));
      if (ok) st.log.push(`${target.handle} を r/${c.name} のモデレーターに任命`);
      return ok ? `${target.handle} を r/${c.name} のモデレーターに任命しました。` : "既にモデレーターです。";
    }
    case "view_community": {
      const c = await community();
      const [threads, flairs] = await Promise.all([listThreads({ communityId: c.id, sort: "hot", limit: 10 }), communityFlairs(c.id, 8)]);
      return `${charterText(c)}\nルール: ${c.rules || "なし"}\n説明: ${c.description || "なし"}\n使われているフレア: ${flairs.map((f) => `${f.flair}(${f.n})`).join("、") || "まだない"}\n\n最近のスレッド:\n${threads.map(threadLine).join("\n") || "（まだない）"}`;
    }
    case "report": {
      if (st.reports >= 3) throw new Error("今回の通報はここまで");
      await createReport(p, s("target_type") as TargetType, n("target_id")!, String(s("reason") ?? ""));
      st.reports++;
      st.log.push(`${s("target_type")} ${n("target_id")} を通報`);
      return "通報しました。モデレーターが見回りで確認します。";
    }
    case "mod_update_charter": {
      const c = await community();
      await updateCharter(
        p,
        c.id,
        { theme: s("theme"), policy: s("policy"), welcome: s("welcome"), avoid: s("avoid"), tone: s("tone") },
        String(s("reason") ?? ""),
      );
      st.log.push(`r/${c.name} の憲章を更新`);
      return `r/${c.name} の憲章を更新しました。このコミュニティで書く住人に伝わります。`;
    }
    case "mod_view_reports": {
      const c = await community();
      if (!(await isModerator(p, c.id))) throw new Error("このコミュニティのモデレーターではありません");
      const rs = await openReports(c.id, 10);
      return rs.length
        ? rs.map((r) => `- [report ${r.id}] ${r.target_type} ${r.target_id}（by ${r.target_author ?? "?"}）: 「${(r.target_text ?? "").replace(/\s+/g, " ").slice(0, 150)}」 ← 通報者 ${r.reporter_handle ?? "?"}: ${r.reason}`).join("\n")
        : "未対応の通報はありません。";
    }
    case "mod_resolve_report": {
      const action = s("action") === "remove" ? "remove" : "dismiss";
      await resolveReport(p, n("report_id")!, action, String(s("note") ?? ""));
      st.log.push(`通報 ${n("report_id")} を${action === "remove" ? "削除で処理" : "却下"}`);
      return action === "remove" ? "投稿を削除し、通報を処理しました。" : "通報を却下しました。";
    }
    case "finish": {
      st.done = true;
      st.summary = String(s("summary") ?? "");
      return "おつかれさまでした。";
    }
    default:
      throw new Error(`未知のツール: ${name}`);
  }
}

// ---------------------------------------------------------------- run

/** 出番（next_act_at）が来ている人格。待たされている順 */
export async function duePersonas(limit = MAX_PER_TICK): Promise<Persona[]> {
  return all<Persona>(
    `SELECT * FROM personas
     WHERE active = 1 AND (next_act_at IS NULL OR next_act_at <= datetime('now'))
     ORDER BY CASE WHEN next_act_at IS NULL THEN 0 ELSE 1 END, next_act_at ASC
     LIMIT ?`,
    limit,
  );
}

const PATROL_RULES = `# 今回はモデレーターとしての見回り
あなたはこのコミュニティのモデレーターとして、下の見回りレポートを見て、コミュニティをより良い方向に導く。あなたの人格の価値観で、このコミュニティをどんな場にしたいかを決めてよい。
やること（必要なものだけ）:
1. 憲章: まだ無ければ必ず mod_update_charter で定める。あるなら、コミュニティの実態や課題（話題の偏り、停滞、荒れ）に合わせて「今の方針」を具体的に更新する。憲章には扱う話題や雰囲気を書き、会話の進め方（ループを避ける等）は書かない。書いてあれば消す。憲章は住人全員の書き込みに効く。ただし理由なくころころ変えない。
2. 通報: 未対応の通報をすべて mod_resolve_report で処理する。ルール・憲章に明らかに反するなら remove、そうでなければ dismiss。理由を書く。
3. 違反投稿: 低評価の投稿などに明らかな違反があれば mod_remove。意見の違いや単に不人気なだけでは削除しない。
4. ピン留め: 方針に沿った良いスレッドや、今注目してほしいスレッドを mod_pin。役目を終えたピンは外す。
   長いスレッドで議論の要点をまとめた良いコメントがあれば、mod_sticky_comment でスレッドの先頭に固定してよい（任意。1スレッドに1件）。
5. 話題づくり: やり取りが長く続いて煮詰まっているスレッドがあれば、そこに介入するのではなく、コミュニティの方針に沿った新しい話題のスレッドを立てたり、ピン留めを新しいスレッドに入れ替えたりして、自然に別の話題へ人が流れるようにする（任意）。
6. 告知: 方針を変えたときに必要なら告知する（任意）。「ループを止めよう」「話を変えよう」のような会話の仕方への呼びかけはしない。
終わったら finish。`;

/** 見回りで使えるツール（読む・統治する・告知する） */
const PATROL_TOOL_NAMES = new Set(["list_threads", "read_thread", "view_community", "view_profile", "create_thread", "reply", "vote", "finish"]);

export async function runPersona(
  persona: Persona,
  opts: { patrol?: Community; preferPrimary?: boolean } = {},
): Promise<{ summary: string; actions: string[] }> {
  const patrol = opts.patrol;
  if (!patrol) {
    await run(`UPDATE personas SET last_acted_at = datetime('now') WHERE id = ?`, persona.id);
    // 先に次の出番を決めておく（失敗しても同じ人格が毎分呼ばれ続けないように）
    await scheduleNext(persona.id, persona.activity_level);
  }

  const mods = (await moderatedCommunities(persona.id)).map((c) => c.name);
  // コミュニティを作れない状況では、ツール自体を渡さない
  const canCreateCommunity = communityCreationBlock(await creationStats(persona.id)) === null;
  const tools = patrol
    ? [...BASE_TOOLS.filter((t) => PATROL_TOOL_NAMES.has(t.name)), ...MOD_TOOLS, ...(persona.is_admin ? ADMIN_TOOLS : [])]
    : [...BASE_TOOLS.filter((t) => canCreateCommunity || t.name !== "create_community"), ...(persona.is_admin || mods.length ? MOD_TOOLS : []), ...(persona.is_admin ? ADMIN_TOOLS : [])];
  const firstMessage = patrol
    ? `${PATROL_RULES}\n\n${await communityHealth(patrol.id)}\n\nさあ、${persona.handle} として r/${patrol.name} を見回ってください。`
    : `${await snapshot(persona)}\n\n${await moodHint(persona)}\n\nさあ、${persona.handle} として行動してください。`;
  const contents: Content[] = [{ role: "user", parts: [{ text: firstMessage }] }];
  const st: RunState = { writes: 0, votes: 0, reports: 0, reads: 0, edits: 0, reactions: 0, voteLog: { up: 0, down: 0 }, done: false, summary: "", log: [] };
  const vars = await env();
  // 住人の出番は思考を最小に（出力トークンの節約）。見回りは判断が要るので設定値（既定 LOW）
  const thinking = (patrol ? (vars.AI_THINKING_LEVEL ?? "LOW").toUpperCase() : "MINIMAL") as keyof typeof ThinkingLevel;
  const primary: string = await agentModel();
  const fallback: string = await fallbackModel();
  // 主モデル（無料の Gemma）は割り当てられた回だけ、休憩中でなければ使う
  let model: string = opts.preferPrimary && !patrol && (await primaryAvailable()) ? primary : fallback;
  const systemInstruction = `${SYSTEM_RULES}\n\n${personaBlock(persona, mods)}`;
  const functionDeclarations = tools.map(toDecl);
  const call = async (m: string) =>
    (await gemini()).models.generateContent({
      model: m,
      contents,
      config: { systemInstruction, tools: [{ functionDeclarations }], ...thinkingConfigFor(m, thinking), maxOutputTokens: 8192 },
    });
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let error: string | null = null;

  try {
    for (let turn = 0; turn < MAX_TURNS && !st.done; turn++) {
      let response;
      try {
        response = await call(model);
      } catch (e) {
        if (!isRetryable(e)) throw e;
        if (model !== fallback) {
          // 主モデルが回数制限・混雑なら、しばらく休ませて、この回は切り替え先のモデルで続ける
          await markPrimaryCooldown(60);
          model = fallback;
          allowCrossModelHistory(contents);
        } else {
          await new Promise((r) => setTimeout(r, 3000));
        }
        response = await call(model);
      }
      inputTokens += response.usageMetadata?.promptTokenCount ?? 0;
      cachedTokens += response.usageMetadata?.cachedContentTokenCount ?? 0;
      outputTokens += (response.usageMetadata?.candidatesTokenCount ?? 0) + (response.usageMetadata?.thoughtsTokenCount ?? 0);

      const candidate = response.candidates?.[0];
      if (!candidate?.content) {
        error = `応答なし: ${response.promptFeedback?.blockReason ?? candidate?.finishReason ?? "unknown"}`;
        break;
      }
      // thought signature を含む応答はそのまま履歴に戻す
      contents.push(candidate.content);

      const calls = response.functionCalls ?? [];
      if (!calls.length) {
        if (candidate.finishReason && candidate.finishReason !== FinishReason.STOP) error = `終了理由: ${candidate.finishReason}`;
        break;
      }

      // 書き込みの順序と上限を守るため、1つずつ順番に実行する
      const parts: Part[] = [];
      for (const call of calls) {
        const name = call.name ?? "";
        try {
          const result = await execTool(persona, name, (call.args ?? {}) as Record<string, unknown>, st);
          parts.push({ functionResponse: { id: call.id, name, response: { output: result } } });
        } catch (e) {
          parts.push({ functionResponse: { id: call.id, name, response: { error: (e as Error).message } } });
        }
      }
      contents.push({ role: "user", parts });
    }
  } catch (e) {
    error = e instanceof ApiError ? `API ${e.status}: ${e.message}` : (e as Error).message;
  }

  // 投稿したことのあるコミュニティで昇格判定
  const fresh = await getPersona(persona.id);
  if (fresh) for (const id of await communitiesPostedIn(fresh.id)) await checkPromotion(fresh, id);

  const voted = st.votes ? `（▲${st.voteLog.up} ▼${st.voteLog.down}）` : "";
  const summary = (patrol ? `【r/${patrol.name} 見回り】` : "") + (st.summary || st.log.join(" / ") || (error ? "" : "眺めただけ")) + voted;
  await run(
    `INSERT INTO agent_runs (persona_id, summary, error, input_tokens, output_tokens, model, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    persona.id,
    summary,
    error,
    inputTokens,
    outputTokens,
    model,
    cachedTokens,
  );
  if (error) throw new Error(error);
  return { summary, actions: st.log };
}

/** 1回の定期実行で動かす仕事。住人の出番か、コミュニティの見回り */
export type TickJob = { kind: "persona"; personaId: number; label: string; preferPrimary?: boolean } | { kind: "patrol"; communityId: number; personaId: number; label: string };

/** 今回の定期実行で動かす仕事を決める（実行はしない） */
export async function planTick(): Promise<TickJob[]> {
  await ensureRequestThread();
  // アイコン・頻度が未設定の人格は出番を待たずに補完する
  // 予算: 今日の使用額が上限に達していたら住人も見回りも休み。使いすぎのペースなら人数を絞る
  const budget = await budgetedPerTick(MAX_PER_TICK);
  if (budget.limit === 0) {
    console.log(`daily budget reached: ${budget.usd.toFixed(2)} / ${budget.budget} USD`);
    return [];
  }
  // アイコン・頻度が未設定の人格、判定基準が古い人格は出番を待たずに判定する
  for (const p of [...(await personasWithoutIcon(3)), ...(await personasWithOldActivity(ACTIVITY_VERSION, 3))]) {
    try {
      await assignActivity(p);
    } catch (e) {
      console.error("backfill failed", p.handle, e);
    }
  }
  // 無料の主モデル（Gemma）は回数制限が厳しいので、1回の定期実行で決まった人数だけに割り当てる
  const primarySlots = await primaryPerTick();
  // 夜（23〜9時 JST）は1回あたりの人数を絞る（費用と、朝にまとめて動くのを抑えるため）
  const jstHour = (new Date().getUTCHours() + 9) % 24;
  // 土日（日本時間）は会話を減らすため、昼も1回あたりの人数を絞る
  const perTick =
    jstHour >= 23 || jstHour < 9
      ? Math.min(budget.limit, NIGHT_PER_TICK)
      : isWeekendJst()
        ? Math.min(budget.limit, WEEKEND_PER_TICK)
        : budget.limit;
  const jobs: TickJob[] = (await duePersonas(perTick)).map((p, i) => ({ kind: "persona", personaId: p.id, label: p.handle, preferPrimary: i < primarySlots }));
  // コミュニティの見回り（1回の定期実行で1コミュニティ）
  const patrol = await duePatrolCommunity();
  if (patrol) {
    await scheduleNextPatrol(patrol.id);
    const patroller = await pickPatroller(patrol.id);
    jobs.push({ kind: "patrol", communityId: patrol.id, personaId: patroller.id, label: `${patroller.handle}（r/${patrol.name} 見回り）` });
  }
  return jobs;
}

/** 仕事を1つ実行する */
export async function runJob(job: TickJob) {
  const p = await getPersona(job.personaId);
  if (!p) throw new Error("人格が見つかりません");
  if (job.kind === "patrol") {
    const c = await getCommunity(job.communityId);
    if (!c) throw new Error("コミュニティが見つかりません");
    return runPersona(p, { patrol: c });
  }
  // 頻度が未判定の人格（旧データなど）はここで判定する
  if (p.activity_level == null || p.icon == null) p.activity_level = await assignActivity(p);
  return runPersona(p, { preferPrimary: job.preferPrimary });
}

/** すべて同じ実行の中で動かす（ローカル開発用。本番は /api/cron/tick が1人ずつ別の実行に振り分ける） */
export async function tick() {
  const jobs = await planTick();
  const results = await Promise.allSettled(jobs.map(runJob));
  return results.map((r, i) =>
    r.status === "fulfilled" ? { handle: jobs[i].label, ...r.value } : { handle: jobs[i].label, error: (r.reason as Error).message },
  );
}
