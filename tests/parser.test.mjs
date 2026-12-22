import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTicketText, parseNum } from '../js/parser.js';

test('nombres français', () => {
  assert.equal(parseNum('22,50'), 22.5); assert.equal(parseNum('1 234,56 €'), 1234.56); assert.equal(parseNum('1.85'), 1.85);
});

test('ticket simple type Winamax', () => {
  const r = parseTicketText(`WINAMAX
Pari simple
Football - Ligue 1
PSG - Marseille
Résultat du match
PSG 1,65
Mise 22,50 €
Gains potentiels 37,13 €
Réf : WX8F3K2L9
21/12/2026 21:00
Pari validé`);
  assert.equal(r.kind, 'ticket');
  assert.equal(r.fields.bookmaker, 'Winamax');
  assert.equal(r.fields.stake, 22.5);
  assert.equal(r.fields.potentialReturn, 37.13);
  assert.equal(r.fields.totalOdds, 1.65);
  assert.equal(r.fields.ref, 'WX8F3K2L9');
  assert.equal(r.selections[0].event, 'PSG - Marseille');
  assert.equal(r.fields.sport, 'Football');
  assert.equal(r.confidence.stake, 'high');
});

test('combiné Betclic : cote produit si pas de cote totale', () => {
  const r = parseTicketText(`Betclic
Combiné 2 sélections
Lyon - Lens
Lyon 2,10
Real Madrid - Getafe
Real Madrid 1,40
Mise 10,00 €`);
  assert.equal(r.fields.type, 'combo');
  assert.equal(r.selections.length, 2);
  assert.equal(r.fields.totalOdds, 2.94);
  assert.equal(r.confidence.totalOdds, 'low');
  assert.equal(r.fields.potentialReturn, 29.4);
});

test('image sans rapport : aucun ticket', () => {
  const r = parseTicketText('Rappel : rendez-vous chez le dentiste mardi 14h\nAcheter du pain');
  assert.equal(r.kind, 'unrelated');
});

test('capture de résultat reconnue comme résultat', () => {
  const r = parseTicketText('Unibet\nMes paris\nNantes - Brest\nMise 5,00 €\nCote 2,00\nGagné\nGains 10,00 €');
  assert.equal(r.kind, 'result');
  assert.equal(r.fields.shownStatus, 'won');
});

test('incohérence mise × cote signalée', () => {
  const r = parseTicketText('Mise 10,00 €\nCote 2,00\nGains potentiels 50,00 €\nLille - Nice');
  assert.ok(r.notes.length > 0);
  assert.equal(r.confidence.potentialReturn, 'low');
});
