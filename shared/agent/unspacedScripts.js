/**
 * Scripts written without spaces between words, as a character class. Word
 * boundaries mean nothing in them, so a quotation is measured and matched by
 * character. It never decides which language a text is in.
 */
export const UNSPACED_SCRIPT = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]';
