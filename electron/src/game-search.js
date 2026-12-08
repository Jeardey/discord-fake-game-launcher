const romanNumeralPattern = /(?<![\p{L}\p{N}_])(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})(?![\p{L}\p{N}_])/gu;
const romanValues = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

function romanToNumber(numeral) {
  let total = 0;
  for (let index = 0; index < numeral.length; index++) {
    const value = romanValues[numeral[index]];
    const next = romanValues[numeral[index + 1]];
    total += value < next ? -value : value;
  }
  return String(total);
}

function indexGameName(name) {
  const literal = name.toLowerCase();
  const numbered = name
    .replace(/[Ⅰ-ⅿ]+/g, numeral => numeral.normalize('NFKC').toUpperCase())
    .replace(romanNumeralPattern, romanToNumber)
    .toLowerCase();
  return { literal, numbered: numbered === literal ? '' : numbered };
}

function createGameSearch(filter) {
  const term = String(filter || '').trim().toLowerCase();
  const numberPattern = /\d/.test(term) ? new RegExp(
    term.split(/(\d+)/).map((part, index) => {
      if (index % 2) return `(?<!\\d)${part}(?!\\d)`;
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('')
  ) : null;

  return {
    term,
    matchesName: ({ literal, numbered }) =>
      literal.includes(term) || Boolean(numbered && numberPattern?.test(numbered))
  };
}

if (typeof module !== 'undefined') {
  module.exports = { createGameSearch, indexGameName };
}
