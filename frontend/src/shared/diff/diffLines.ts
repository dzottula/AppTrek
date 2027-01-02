export type LineDiffRowType = 'same' | 'added' | 'removed';

export interface LineDiffRow {
  type: LineDiffRowType;
  text: string;
  /** Номер строки в старом тексте (1-based); null у добавленных строк. */
  oldNumber: number | null;
  /** Номер строки в новом тексте (1-based); null у удалённых строк. */
  newNumber: number | null;
}

export interface LineDiffResult {
  rows: LineDiffRow[];
  total: number;
  truncated: boolean;
}

const splitLines = (text: string): string[] =>
  text.length === 0 ? [] : text.replace(/\r\n/g, '\n').split('\n');

/**
 * LCS-таблица для остатков после срезки общего префикса/суффикса. Слишком
 * большая пара остатков (произведение длин) не разворачивается в DP — она
 * возвращается блоками «удалено/добавлено», чтобы дифф не подвешивал вкладку.
 */
const MAX_LCS_CELLS = 1_000_000;

function lcsRows(before: string[], after: string[]): LineDiffRow[] {
  const rows: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length && before[i] === after[j]) {
    rows.push({ type: 'same', text: before[i], oldNumber: null, newNumber: null });
    i += 1;
    j += 1;
  }
  const tail: LineDiffRow[] = [];
  let endI = before.length;
  let endJ = after.length;
  while (endI > i && endJ > j && before[endI - 1] === after[endJ - 1]) {
    tail.unshift({
      type: 'same',
      text: before[endI - 1],
      oldNumber: null,
      newNumber: null,
    });
    endI -= 1;
    endJ -= 1;
  }
  const midOld = before.slice(i, endI);
  const midNew = after.slice(j, endJ);
  if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
    // dp[k][m] — длина НОП для midOld[k:] и midNew[m:].
    const dp: Uint32Array[] = Array.from(
      { length: midOld.length + 1 },
      () => new Uint32Array(midNew.length + 1),
    );
    for (let k = midOld.length - 1; k >= 0; k -= 1) {
      for (let m = midNew.length - 1; m >= 0; m -= 1) {
        dp[k][m] = midOld[k] === midNew[m]
          ? dp[k + 1][m + 1] + 1
          : Math.max(dp[k + 1][m], dp[k][m + 1]);
      }
    }
    let k = 0;
    let m = 0;
    while (k < midOld.length && m < midNew.length) {
      if (midOld[k] === midNew[m]) {
        rows.push({ type: 'same', text: midOld[k], oldNumber: null, newNumber: null });
        k += 1;
        m += 1;
      } else if (dp[k + 1][m] >= dp[k][m + 1]) {
        rows.push({ type: 'removed', text: midOld[k], oldNumber: null, newNumber: null });
        k += 1;
      } else {
        rows.push({ type: 'added', text: midNew[m], oldNumber: null, newNumber: null });
        m += 1;
      }
    }
    while (k < midOld.length) {
      rows.push({ type: 'removed', text: midOld[k], oldNumber: null, newNumber: null });
      k += 1;
    }
    while (m < midNew.length) {
      rows.push({ type: 'added', text: midNew[m], oldNumber: null, newNumber: null });
      m += 1;
    }
  } else {
    for (const text of midOld) {
      rows.push({ type: 'removed', text, oldNumber: null, newNumber: null });
    }
    for (const text of midNew) {
      rows.push({ type: 'added', text, oldNumber: null, newNumber: null });
    }
  }
  return [...rows, ...tail];
}

/**
 * Построчный дифф двух текстов (KNOW-04 §7.2) без новых зависимостей:
 * общий префикс/суффикс срезается, середина сопоставляется наибольшей общей
 * подпоследовательностью. Номера строк проставляются после построения строк;
 * результат ограничен maxRows строками с признаком truncated.
 */
export function diffLines(beforeText: string, afterText: string, maxRows = 400): LineDiffResult {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const rows = lcsRows(before, after);
  let oldNumber = 0;
  let newNumber = 0;
  for (const row of rows) {
    if (row.type !== 'added') {
      oldNumber += 1;
      row.oldNumber = oldNumber;
    }
    if (row.type !== 'removed') {
      newNumber += 1;
      row.newNumber = newNumber;
    }
  }
  const truncated = rows.length > maxRows;
  return {
    rows: truncated ? rows.slice(0, maxRows) : rows,
    total: rows.length,
    truncated,
  };
}
