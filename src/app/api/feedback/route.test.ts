import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const ISSUE_URL = 'https://github.com/o/r/issues/1';
const realFetch = globalThis.fetch;
const realError = console.error;
let calls: { url: string; body: Record<string, string> }[];

/** GitHub·Resend 응답을 흉내 낸다. mail이 'throw'면 네트워크 오류 */
function mockFetch(issueStatus: number, mail: number | 'throw') {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) });
    if (url.includes('api.github.com')) return Response.json({ html_url: ISSUE_URL }, { status: issueStatus });
    if (mail === 'throw') throw new Error('network');
    return Response.json({}, { status: mail });
  }) as typeof fetch;
}

const submit = (body: object) =>
  POST(new Request('http://localhost/api/feedback', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  calls = [];
  console.error = () => {};
  process.env.FEEDBACK_GITHUB_TOKEN = 'gh';
  process.env.RESEND_API_KEY = 're';
  process.env.FEEDBACK_EMAIL_TO = 'owner@example.com';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

test('제출자 이메일은 이슈에 없고 메일에만 있다', async () => {
  mockFetch(201, 200);
  const res = await submit({ message: '좋아요', email: 'user@example.com', page: 'http://x/', locale: 'ko' });
  assert.equal(res.status, 200);
  const [issue, mail] = calls;
  assert.ok(!JSON.stringify(issue.body).includes('user@'));
  assert.ok(!issue.body.body.includes('이메일'));
  assert.equal(mail.body.to, 'owner@example.com');
  assert.equal(mail.body.reply_to, 'user@example.com');
  assert.ok(mail.body.text.includes('user@example.com'));
  assert.ok(mail.body.text.includes(ISSUE_URL));
});

test('이슈 본문의 @이름은 멘션이 되지 않는다', async () => {
  mockFetch(201, 200);
  await submit({ message: '@octocat 안녕' });
  assert.ok(!calls[0].body.body.includes('@octocat'));
});

test('이메일이 없거나 형식이 틀리면 답장 주소를 넣지 않는다', async () => {
  mockFetch(201, 200);
  await submit({ message: 'a' });
  await submit({ message: 'a', email: 'not-an-email' });
  assert.ok(!('reply_to' in calls[1].body));
  assert.ok(!('reply_to' in calls[3].body));
  assert.ok(calls[3].body.text.includes('not-an-email'));
});

test('메일이 실패하거나 설정이 없어도 이슈가 만들어졌으면 성공', async () => {
  mockFetch(201, 500);
  assert.equal((await submit({ message: 'a' })).status, 200);
  mockFetch(201, 'throw');
  assert.equal((await submit({ message: 'a' })).status, 200);
  delete process.env.RESEND_API_KEY;
  calls = [];
  assert.equal((await submit({ message: 'a' })).status, 200);
  assert.equal(calls.length, 1);
});

test('이슈 생성이 실패하면 에러를 돌려주고 메일을 보내지 않는다', async () => {
  mockFetch(403, 200);
  assert.equal((await submit({ message: 'a' })).status, 502);
  assert.equal(calls.length, 1);
});
