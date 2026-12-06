const WEIGHTS = [2, 7, 6, 5, 4, 3, 2, 1];

/** Danish CVR number: 8 digits, modulus-11 check (F05 §3). Spaces are ignored. */
export function normalizeCvr(input: string): string | null {
  const cvr = input.replace(/\s/g, '');
  if (!/^[1-9]\d{7}$/.test(cvr)) return null;
  const sum = [...cvr].reduce((acc, digit, i) => acc + Number(digit) * WEIGHTS[i]!, 0);
  return sum % 11 === 0 ? cvr : null;
}
