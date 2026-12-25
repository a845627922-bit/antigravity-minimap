import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isValidConvId,
  sanitizeUserPrompt,
  sanitizeAssistantReply,
  parseTranscriptContent,
  loadTranscriptTurns,
  clearTranscriptCache
} from '../sidecars/engine/transcript.mjs';
import {
  isLoopbackWorkbenchUrl,
  isCandidatePageTarget,
  sanitizePrefs,
  trimTurnsForClient,
  buildTurnsSignature
} from '../sidecars/engine/main.mjs';
import { DEFAULT_PREFS, getTexts } from '../sidecars/engine/client/i18n.js';

// 1. User prompt sanitization
{
  const res = sanitizeUserPrompt('<USER_REQUEST>你好 @[file:"a.js"] 帮我看下</USER_REQUEST><ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>');
  assert.equal(res.clean, '你好  帮我看下');
}

// 2. Assistant reply Markdown stripping
{
  const md = '### 标题\n- **重点** 是 `code` 和 [链接](https://example.com)\n```js\nconsole.log(1)\n```\n> 引用文本';
  const clean = sanitizeAssistantReply(md);
  assert.ok(clean.includes('标题'), 'keeps heading text');
  assert.ok(clean.includes('重点 是 code 和 链接'), 'strips bold, inline code, links');
  assert.ok(clean.includes('[代码片段]'), 'replaces fenced code blocks');
  assert.ok(!clean.includes('**') && !clean.includes('```') && !clean.includes('https://'), 'removes markdown syntax');
}

// 3. Full transcript parsing with AI reply pairing & undo/rewind pruning
{
  const jsonl = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第一轮提问</USER_REQUEST>', created_at: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', thinking: 'internal thought' }),
    JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '**第一轮回答** 内容很清晰' }),
    JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>会被撤回的提问</USER_REQUEST>' }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '会被撤回的回答' }),
    // Rewind to step_index 3
    JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>撤回后重发的提问</USER_REQUEST>' }),
    JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '最终有效回答' })
  ].join('\n');

  const turns = parseTranscriptContent(jsonl);
  assert.equal(turns.length, 2, 'prunes rewound turn');
  assert.equal(turns[0].preview, '第一轮提问');
  assert.equal(turns[0].replyPreview, '第一轮回答 内容很清晰');
  assert.equal(turns[1].preview, '撤回后重发的提问');
  assert.equal(turns[1].replyPreview, '最终有效回答');
}

// 4. Empty / malformed lines resilience & non-string content type guard
{
  const jsonl = [
    'not-json',
    '',
    JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: { unexpected: true } }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: ['array-content'] }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 2, content: 'Solo turn' })
  ].join('\n');
  const turns = parseTranscriptContent(jsonl);
  assert.equal(turns.length, 3, 'non-string content should not throw or swallow turn');
  assert.equal(turns[0].preview, 'Turn #1');
  assert.equal(turns[2].preview, 'Solo turn');
  assert.deepEqual(sanitizeUserPrompt(null), { raw: '', clean: '' });
  assert.deepEqual(sanitizeUserPrompt(12345), { raw: '', clean: '' });
  assert.equal(sanitizeAssistantReply({}), '');
}

// 5. Long reply truncation
{
  const longReply = '字'.repeat(300);
  const turns = parseTranscriptContent(
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '长回复测试' }) + '\n' +
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: longReply })
  );
  assert.ok(turns[0].replyPreview.endsWith('...'));
  assert.ok(turns[0].replyPreview.length <= 181);
}

// 6. P0-2 convId path traversal validation
{
  assert.equal(isValidConvId('431ce416-77be-48d0-aec4-38d3b811786f'), true);
  assert.equal(isValidConvId('../../etc/passwd'), false);
  assert.equal(isValidConvId('../secret'), false);
  assert.equal(isValidConvId('abc/def'), false);
  assert.equal(isValidConvId('abc\\def'), false);
  assert.equal(isValidConvId(''), false);
  assert.equal(isValidConvId('a'.repeat(200)), false);

  const traversalRes = await loadTranscriptTurns('../../etc/passwd');
  assert.deepEqual(traversalRes, []);
}

// 7. P1-1 transcript stat-cache invalidation on file update
{
  const dir = await mkdtemp(join(tmpdir(), 'agy-minimap-tx-'));
  try {
    clearTranscriptCache();
    const txFile = join(dir, 'transcript.jsonl');
    await writeFile(txFile, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'First' }) + '\n', 'utf8');
    const firstRead = await loadTranscriptTurns('ignored', txFile);
    const cachedRead = await loadTranscriptTurns('ignored', txFile);
    assert.equal(firstRead, cachedRead, 'identical mtime+size returns cached array reference');
    assert.equal(firstRead.length, 1);

    await writeFile(
      txFile,
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'First' }) + '\n' +
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Second' }) + '\n',
      'utf8'
    );
    const updatedRead = await loadTranscriptTurns('ignored', txFile);
    assert.equal(updatedRead.length, 2, 'cache invalidates when file size/mtime changes');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 8. P0-1 strict loopback URL & CDP target filtering
{
  assert.equal(isLoopbackWorkbenchUrl('http://127.0.0.1:41234/'), true);
  assert.equal(isLoopbackWorkbenchUrl('http://localhost:8080/c/123'), true);
  assert.equal(isLoopbackWorkbenchUrl('http://[::1]:5000/'), true);
  assert.equal(isLoopbackWorkbenchUrl('https://evil.com/?localhost'), false);
  assert.equal(isLoopbackWorkbenchUrl('http://localhost.evil.com/'), false);
  assert.equal(isLoopbackWorkbenchUrl('http://127.0.0.1.evil.com/'), false);
  assert.equal(isLoopbackWorkbenchUrl('http://user:pass@127.0.0.1:3000/'), false);
  assert.equal(isLoopbackWorkbenchUrl('file:///etc/passwd'), false);
  assert.equal(isLoopbackWorkbenchUrl('devtools://devtools/bundled/inspector.html'), false);

  assert.equal(
    isCandidatePageTarget({
      type: 'page',
      url: 'http://127.0.0.1:43210/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1'
    }, 9222),
    true
  );
  assert.equal(
    isCandidatePageTarget({
      type: 'page',
      url: 'https://evil.com/?localhost',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1'
    }, 9222),
    false
  );
  assert.equal(
    isCandidatePageTarget({
      type: 'webview',
      url: 'http://127.0.0.1:3000/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2'
    }, 9222),
    false
  );
  assert.equal(
    isCandidatePageTarget({
      type: 'page',
      url: 'http://127.0.0.1:43210/',
      webSocketDebuggerUrl: 'ws://evil.com:9222/devtools/page/1'
    }, 9222),
    false
  );
}

// 9. Prefs whitelist sanitization, streaming signature & payload trimming
{
  const safe = sanitizePrefs({
    disableAutoScrollOnSend: false,
    language: 'en',
    markerColor: '#ff0000',
    injectedKey: 'evil'
  });
  assert.deepEqual(safe, { disableAutoScrollOnSend: false, language: 'en' });
  assert.deepEqual(sanitizePrefs({ disableAutoScrollOnSend: 'yes', language: 'fr' }), {
    disableAutoScrollOnSend: true,
    language: 'auto'
  });

  const prefix50 = 'A'.repeat(50);
  const sigA = buildTurnsSignature('conv-1', [{ index: 1, preview: 'q', replyPreview: prefix50 + 'part1' }]);
  const sigB = buildTurnsSignature('conv-1', [{ index: 1, preview: 'q', replyPreview: prefix50 + 'part2' }]);
  assert.notEqual(sigA, sigB, 'signature must detect streaming updates beyond first 32 chars');

  const trimmed = trimTurnsForClient([{
    index: 1,
    stepIndex: 0,
    preview: 'short',
    replyPreview: 'reply',
    fullText: 'X'.repeat(5000),
    cleanText: 'Y'.repeat(5000),
    createdAt: ''
  }]);
  assert.equal(trimmed[0].fullText.length, 240);
  assert.equal(trimmed[0].cleanText.length, 240);
}

// 10. i18n dictionary coverage for Minimap 2.0 card/bookmark/loading texts
{
  assert.deepEqual(DEFAULT_PREFS, { disableAutoScrollOnSend: true, language: 'auto' });
  for (const lang of ['zh', 'en']) {
    const texts = getTexts(lang);
    assert.ok(texts.bookmarkAriaLabel.length > 0);
    assert.ok(texts.bookmarkAdd.length > 0);
    assert.ok(texts.bookmarkRemove.length > 0);
    assert.ok(texts.replyPendingFallback.length > 0);
    assert.ok(texts.expandingTurn(3).includes('3'));
  }
}

console.log('ALL_TRANSCRIPT_AND_ENGINE_TESTS_PASSED (10/10)');
