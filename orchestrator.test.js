import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTurnActor } from './tools/orchestrator.mjs';

test('orkestratör tur olayından boşluklu ajan adını okur', () => {
 const cases = [
  ['Sıra: Ajan 1 (Tur 1)', 'Ajan 1'],
  ['Sıra: No 2 (Tur 3) — elle geçiş', 'No 2'],
  ['Sıra: Tek (Tur 12)', 'Tek'],
  ['Sıra:  Ajan 1  (Tur 1)', 'Ajan 1'],
  ['Sıra: A (B) (Tur 2) — devir', 'A (B)'],
  ['başka bir olay', null],
  ['', null],
  [null, null],
 ];
 for (const [input, expected] of cases) assert.equal(parseTurnActor(input), expected);
});
