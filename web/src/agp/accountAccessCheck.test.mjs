import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const timeUrl = dataUrl(ts.transpileModule(fs.readFileSync(new URL('./time.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext },
}).outputText);
const linkWithCopyUrl = dataUrl(ts.transpileModule(fs.readFileSync(new URL('./LinkWithCopy.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
}).outputText
  .replaceAll('"react/jsx-runtime"', JSON.stringify(import.meta.resolve('react/jsx-runtime')))
  .replaceAll("'react'", JSON.stringify(import.meta.resolve('react')))
  .replaceAll('"react"', JSON.stringify(import.meta.resolve('react'))));
const sharedUrl = dataUrl('export const Button = () => null; export const ErrorMessage = () => null;');
const code = ts.transpileModule(fs.readFileSync(new URL('./AccountAccessCheck.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
}).outputText.replaceAll('"react/jsx-runtime"', JSON.stringify(import.meta.resolve('react/jsx-runtime')))
  .replaceAll("'./shared'", JSON.stringify(sharedUrl))
  .replaceAll("'./LinkWithCopy'", JSON.stringify(linkWithCopyUrl))
  .replaceAll("'./time'", JSON.stringify(timeUrl));
const { AccessCheckStatus } = await import(dataUrl(code));
const { LinkedText } = await import(linkWithCopyUrl);
const result = {
  outcome: 'banned', comparison: 'same', checked_at: '2026-11-15T03:56:10Z',
  duration_ms: 216, reason: 'tos_violation', message: 'Блокировка подтверждена.',
  evidence: { stage: 'generation', http_status: 403 },
};
const render = (value) => renderToStaticMarkup(createElement(AccessCheckStatus, { result: value }));
test('shows Google response and measured duration outside collapsed diagnostics', () => {
  const visible = render(result).split('<details>')[0];
  assert.match(visible, /216 мс/);
  assert.match(visible, /Ответ Google \(генерация\): HTTP 403/);
  assert.match(visible, /07:56:10.*Самара/);
  assert.match(render({ ...result, duration_ms: 0 }), /0 мс/);
});
test('OAuth failure and legacy results do not imply a Google generation response or measured time', () => {
  const html = render({ ...result, duration_ms: undefined, outcome: 'inconclusive', evidence: { stage: 'oauth' } });
  assert.match(html, /Длительность: не измерена/);
  assert.match(html, /Проверка остановилась на OAuth: ответ Google не получен/);
  assert.doesNotMatch(html, /HTTP 403/);
});
test('renders clear validation badge and safe Google verification link for VALIDATION_REQUIRED', () => {
  const html = render({
    ...result,
    outcome: 'inconclusive',
    reason: 'validation_required',
    message: 'Google требует подтвердить аккаунт (VALIDATION_REQUIRED).',
    evidence: {
      stage: 'generation',
      http_status: 403,
      rule_id: 'google.account.validation-required',
      validation_url: 'https://accounts.google.com/signin/continue?sarp=1',
    },
  });
  assert.match(html, /Требуется проверка Google/);
  assert.match(html, /href="https:\/\/accounts\.google\.com\/signin\/continue\?sarp=1"/);
  assert.match(html, /Копировать/);
});

test('LinkedText renders inline URLs as clickable links with copy buttons', () => {
  const html = renderToStaticMarkup(createElement(LinkedText, {
    text: '{"validation_url":"https://accounts.google.com/signin/continue?sarp=1&foo=bar"}',
  }));
  assert.match(html, /href="https:\/\/accounts\.google\.com\/signin\/continue\?sarp=1&amp;foo=bar"/);
  assert.match(html, /Копировать/);
});
