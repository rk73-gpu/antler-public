/** 名前など1行の文字列から、制御文字と、見えない文字・表示順を変える文字を取り除く */
export function cleanLine(text: string) {
  return text.toWellFormed()
    .replace(/\u200d(?!\p{Extended_Pictographic})/gu, '') // 絵文字をつなぐ場合だけ残す
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]|(?!\u200d)\p{Cf}/gu, '')
    .trim()
}

/** 本文用。改行とタブは残す */
export function cleanBody(text: string) {
  return text.toWellFormed().replace(/\r\n?/g, '\n').replace(/(?![\n\t])\p{Cc}/gu, '').trim()
}
