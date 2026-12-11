/**
 * data.js —— 馆藏借还流水的确定性现算层。
 *
 * 服务开机时按固定规则（mulberry32 确定性伪随机 + 固定种子）一次性算出
 * 全量 10400 笔流水；同一索书号全局唯一，任何重启结果完全一致，
 * 不落地任何临时数据库或打包数据文件。
 */

/** 固定种子的 mulberry32：同种子永远产生同一序列，保证“现算可复现”。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 四处馆藏分库（库房）。capacity 为当日书车初始运力。 */
export const STACKS = [
  { id: 'rare',    name: '古籍善本室',   prefix: 'GUJI',   capacity: 25, sealed: false },
  { id: 'foreign', name: '外文原刊室',   prefix: 'WW',     capacity: 25, sealed: false },
  { id: 'social',  name: '社科开架库',   prefix: 'SK',     capacity: 40, sealed: false },
  { id: 'dense',   name: '密集典藏库',   prefix: 'MJ',     capacity: 30, sealed: false },
];

/** 各库房分配条数：合计 10400，即“万余笔”。 */
const SIZES = { rare: 1200, foreign: 1800, social: 3600, dense: 3800 };

/** 流通状态及其确定性权重阈值。 */
const STATUS_TABLE = [
  { key: 'on_shelf',  label: '在架可借', cut: 0.55 },
  { key: 'on_loan',   label: '借出未还', cut: 0.80 },
  { key: 'returning', label: '还回待归', cut: 0.90 },
  { key: 'reserved',  label: '预约锁定', cut: 0.96 },
  { key: 'repair',    label: '送装修护', cut: 1.00 },
];

const TITLES = [
  '地方志丛刊', '宋元版本图录', '明清别集', '敦煌写经校录', '内阁大库档册',
  '汉学研究季刊', '剑桥欧洲史', '自然科学年报', '东亚学报合订本', '近代报刊缩微卷',
  '社会学通论', '经济史稿', '法律评论汇编', '城市治理文选', '人口统计年报',
  '民国期刊汇编', '谱牒档案', '线装文集', '金石拓片集', '馆际调拨底册',
];

const AUTHORS = [
  '馆内编目组', '典藏委员会', '史地学社', '翻译组', '采访部',
  '参考咨询室', '特藏整理组', '流通合编', '古籍校勘组', '外文采编组',
];

function pickStatus(r) {
  for (const s of STATUS_TABLE) {
    if (r < s.cut) return { key: s.key, label: s.label };
  }
  return { key: 'on_shelf', label: '在架可借' };
}

/**
 * 开机现算全量流水。返回 { records, byStack, indexMap }。
 * 索书号形如 GUJI-0001 / WW-0042 / SK-1234 / MJ-3800，库房内唯一且全局不撞号。
 */
export function generateCatalog() {
  const rand = mulberry32(20261211);
  const records = [];
  const byStack = {};
  const indexMap = new Map();

  const baseTime = Date.UTC(2026, 11, 11, 0, 0, 0);

  for (const stack of STACKS) {
    const size = SIZES[stack.id];
    byStack[stack.id] = [];
    for (let i = 1; i <= size; i++) {
      const r1 = rand();
      const r2 = rand();
      const r3 = rand();
      const callNo = `${stack.prefix}-${String(i).padStart(4, '0')}`;
      const status = pickStatus(r1);
      const record = {
        id: records.length,
        callNo,
        stackId: stack.id,
        stackName: stack.name,
        title: TITLES[Math.floor(r2 * TITLES.length)],
        author: AUTHORS[Math.floor(r3 * AUTHORS.length)],
        status: status.key,
        statusLabel: status.label,
        // 确定性时间戳：按全量序号线性铺开，重启不变
        updatedAt: new Date(baseTime + records.length * 7000).toISOString(),
      };
      byStack[stack.id].push(record.id);
      indexMap.set(callNo, record.id);
      records.push(record);
    }
  }

  return { records, byStack, indexMap, total: records.length };
}
