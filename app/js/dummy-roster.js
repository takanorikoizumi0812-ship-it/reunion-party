// 架空名簿120件ジェネレーター（テスト専用・実在個人情報なし）
// 件数は仕様書に合わせ A組31 / B組26 / C組33 / D組30 = 計120件

export const DUMMY_ROSTER_VERSION = 'dummy-v20270103-1';

const LAST_NAMES = [
  ['青木', 'あおき'], ['池田', 'いけだ'], ['伊藤', 'いとう'], ['井上', 'いのうえ'],
  ['上田', 'うえだ'], ['遠藤', 'えんどう'], ['大野', 'おおの'], ['岡本', 'おかもと'],
  ['加藤', 'かとう'], ['金子', 'かねこ'], ['木村', 'きむら'], ['小林', 'こばやし'],
  ['斎藤', 'さいとう'], ['坂本', 'さかもと'], ['佐藤', 'さとう'], ['清水', 'しみず'],
  ['杉山', 'すぎやま'], ['鈴木', 'すずき'], ['高橋', 'たかはし'], ['田中', 'たなか'],
  ['中川', 'なかがわ'], ['中村', 'なかむら'], ['西村', 'にしむら'], ['野口', 'のぐち'],
  ['橋本', 'はしもと'], ['林', 'はやし'], ['原田', 'はらだ'], ['藤田', 'ふじた'],
  ['前田', 'まえだ'], ['松田', 'まつだ'], ['松本', 'まつもと'], ['三浦', 'みうら'],
  ['村上', 'むらかみ'], ['森本', 'もりもと'], ['山口', 'やまぐち'], ['山田', 'やまだ'],
  ['山本', 'やまもと'], ['横山', 'よこやま'], ['吉田', 'よしだ'], ['渡辺', 'わたなべ'],
];

const FIRST_NAMES = [
  ['愛', 'あい'], ['彩花', 'あやか'], ['健太', 'けんた'], ['翔太', 'しょうた'],
  ['さくら', 'さくら'], ['大輝', 'だいき'], ['拓海', 'たくみ'], ['美咲', 'みさき'],
  ['陽菜', 'ひな'], ['悠人', 'ゆうと'], ['結衣', 'ゆい'], ['陸', 'りく'],
  ['涼太', 'りょうた'], ['凛', 'りん'], ['蒼', 'あおい'], ['海斗', 'かいと'],
  ['真央', 'まお'], ['遥', 'はるか'], ['蓮', 'れん'], ['奈々', 'なな'],
  ['光', 'ひかる'], ['舞', 'まい'], ['優', 'ゆう'], ['健司', 'けんじ'],
  ['琴音', 'ことね'], ['直樹', 'なおき'], ['杏奈', 'あんな'], ['誠', 'まこと'],
  ['詩織', 'しおり'], ['大和', 'やまと'],
];

const CLASS_COUNTS = [
  ['A組', 31],
  ['B組', 26],
  ['C組', 33],
  ['D組', 30],
];

export function createDummyRoster() {
  const entries = [];
  let globalIdx = 0;

  for (const [className, count] of CLASS_COUNTS) {
    const classCode = className[0];
    const classItems = [];

    for (let i = 0; i < count; i++) {
      // A組の先頭2名を意図的な同姓同名ペアにして異常系テストに使う
      if (className === 'A組' && (i === 0 || i === 1)) {
        classItems.push({
          name: '田中 健太',
          kana: 'たなか けんた',
          preCheckRequired: false,
          preCheckNote: '',
        });
        continue;
      }

      const ln = LAST_NAMES[(globalIdx * 7 + i * 3) % LAST_NAMES.length];
      const fn = FIRST_NAMES[(globalIdx * 5 + i * 11 + classCode.charCodeAt(0)) % FIRST_NAMES.length];
      globalIdx++;

      // 意図的に同じ姓＋名が偶然重ならないようチェック
      let name = `${ln[0]} ${fn[0]}`;
      let kana = `${ln[1]} ${fn[1]}`;
      if (name === '田中 健太') {
        name = `${ln[0]} 陽菜`;
        kana = `${ln[1]} ひな`;
      }

      classItems.push({
        name,
        kana,
        preCheckRequired: false,
        preCheckNote: '',
      });
    }

    // 事前要確認を A組1件・C組1件 に設定
    if (className === 'A組') {
      classItems[5].preCheckRequired = true;
      classItems[5].preCheckNote = '申込回答と台帳の漢字表記ゆれ確認（テスト）';
    }
    if (className === 'C組') {
      classItems[10].preCheckRequired = true;
      classItems[10].preCheckNote = '申込締切後の変更連絡確認（テスト）';
    }

    // ふりがな順に並べてから不変の受付IDを振る
    classItems.sort((a, b) => a.kana.localeCompare(b.kana, 'ja'));

    classItems.forEach((item, idx) => {
      const seq = String(idx + 1).padStart(3, '0');
      const entry = {
        checkinId: `R74-${classCode}${seq}`,
        className,
        name: item.name,
        kana: item.kana,
        initialStatus: 'pending',
        preCheckRequired: item.preCheckRequired,
      };
      if (item.preCheckNote) {
        entry.preCheckNote = item.preCheckNote;
      }
      entries.push(entry);
    });
  }

  return {
    version: DUMMY_ROSTER_VERSION,
    isDummy: true,
    generatedAt: '2026-12-30T21:00:00+09:00',
    counts: { A組: 31, B組: 26, C組: 33, D組: 30, total: 120 },
    entries,
  };
}
