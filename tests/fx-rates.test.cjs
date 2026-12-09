'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(process.env.SIZER_HTML || path.join(__dirname, '..', 'index.html'), 'utf8');
const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];

function harness() {
  const fields = new Map();
  const make = () => ({
    value: '', textContent: '', style: {}, children: [], listeners: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    appendChild(node) { this.children.push(node); },
  });
  const field = (id) => {
    if (!fields.has(id)) fields.set(id, make());
    return fields.get(id);
  };
  const requests = [];
  const context = vm.createContext({
    document: { getElementById: field, createElement: make, querySelectorAll: () => [] },
    fetch: (url) => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
  });
  Object.entries({ acctCcy: 'USD', balance: '10000', riskValue: '1', entry: '0.85', stop: '0.849' })
    .forEach(([id, value]) => { field(id).value = value; });
  vm.runInContext(script, context);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const market = (symbol) => vm.runInContext('selectMarket(' + JSON.stringify(symbol) + ')', context);
  const input = (id, value, event = 'input') => {
    field(id).value = value;
    field(id).listeners[event]();
  };
  const answer = async (i, to, rate) => {
    requests[i].resolve({ json: async () => ({ rates: { [to]: rate } }) });
    await flush();
  };
  return { field, requests, market, input, answer, flush };
}

for (const wrongFirst of [true, false]) {
  test('switching back to a pending pair: ' + (wrongFirst ? 'other response first' : 'active response first'), async () => {
    const h = harness();
    h.market('EURGBP');
    h.market('HK50');
    h.market('EURGBP');
    assert.equal(h.requests.length, 2);
    assert.match(h.requests[0].url, /base=GBP&symbols=USD/);
    assert.match(h.requests[1].url, /base=HKD&symbols=USD/);
    assert.equal(h.field('fxInput').value, '');
    assert.equal(h.field('lotsOut').textContent, '—');
    if (wrongFirst) {
      await h.answer(1, 'USD', 0.128);
      assert.equal(h.field('fxInput').value, '');
      assert.equal(h.field('lotsOut').textContent, '—');
      assert.equal(h.field('actualRisk').textContent, '—');
      await h.answer(0, 'USD', 1.25);
    } else {
      await h.answer(0, 'USD', 1.25);
      assert.equal(h.field('lotsOut').textContent, '0.80');
      await h.answer(1, 'USD', 0.128);
    }
    assert.equal(+h.field('fxInput').value, 1.25);
    assert.equal(h.field('lotsOut').textContent, '0.80');
    h.market('HK50');
    assert.equal(+h.field('fxInput').value, 0.128);
    assert.equal(h.requests.length, 2);
  });
}

test('manual entry stays in control while active fetch completes; blank/invalid does not size', async () => {
  const h = harness();
  h.market('EURGBP');
  h.input('fxInput', '2');
  assert.equal(h.field('lotsOut').textContent, '0.50');
  await h.answer(0, 'USD', 1.25);
  assert.equal(h.field('fxInput').value, '2');
  h.input('fxInput', '');
  assert.equal(h.field('lotsOut').textContent, '—');
  h.input('fxInput', '-1');
  assert.equal(h.field('lotsOut').textContent, '—');
  h.market('EURUSD');
  assert.equal(h.field('fxRow').style.display, 'none');
  assert.equal(h.field('lotsOut').textContent, '1.00');
  h.market('EURGBP');
  assert.equal(h.field('lotsOut').textContent, '0.80');
});

test('account currency change resets manual rate and uses the exact new pair', async () => {
  const h = harness();
  h.market('EURGBP');
  h.input('fxInput', '2');
  h.input('acctCcy', 'HKD', 'change');
  assert.match(h.requests[1].url, /base=GBP&symbols=HKD/);
  await h.answer(0, 'USD', 1.25);
  assert.equal(h.field('lotsOut').textContent, '—');
  await h.answer(1, 'HKD', 10);
  assert.equal(h.field('lotsOut').textContent, '0.10');
});

test('USD-base derived rate is refreshed as entry changes; no network request', () => {
  const h = harness();
  h.input('entry', '150');
  h.input('stop', '149');
  h.market('USDJPY');
  assert.ok(Math.abs(+h.field('fxInput').value - 1 / 150) < 1e-8);
  assert.equal(h.field('lotsOut').textContent, '0.15');
  h.input('entry', '151');
  assert.ok(Math.abs(+h.field('fxInput').value - 1 / 151) < 1e-8);
  assert.equal(h.requests.length, 0);
});

test('offline fallback never substitutes an unrelated rate', async () => {
  const h = harness();
  h.market('EURGBP');
  h.requests[0].reject(Error('offline'));
  await h.flush();
  assert.match(h.requests[1].url, /latest\/GBP/);
  await h.answer(1, 'USD', Infinity);
  assert.equal(h.field('lotsOut').textContent, '—');
  assert.match(h.field('fxHint').textContent, /UNAVAILABLE/);
  h.input('fxInput', '1.25');
  assert.equal(h.field('lotsOut').textContent, '0.80');
});
