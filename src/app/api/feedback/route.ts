import { NextResponse } from 'next/server';

// 피드백을 GitHub 이슈로 만들고, 제출자 이메일까지 담아 운영자에게 메일로 알린다.
// 이슈 레포가 public이라 제출자 이메일은 이슈에 쓰지 않고 메일에만 넣는다.
// - FEEDBACK_GITHUB_TOKEN: 대상 레포에 이슈 쓰기 권한이 있는 fine-grained PAT (필수)
// - FEEDBACK_GITHUB_REPO: 이슈를 만들 레포 (기본: myc0603/cloud-cost)
// - RESEND_API_KEY, FEEDBACK_EMAIL_TO: 알림 메일용. 없거나 발송에 실패해도 이슈가 만들어졌으면 성공으로 응답
//   도메인 인증 없이 resend.dev 발신 주소를 쓰므로 FEEDBACK_EMAIL_TO는 Resend 가입 주소여야 한다
const REPO = process.env.FEEDBACK_GITHUB_REPO ?? 'myc0603/cloud-cost';
const MAX_MESSAGE = 2000;

async function sendMail(subject: string, text: string, replyTo?: string) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.FEEDBACK_EMAIL_TO;
  if (!key || !to) {
    console.error('feedback: RESEND_API_KEY or FEEDBACK_EMAIL_TO not set');
    return;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Cloud Cost <onboarding@resend.dev>',
        to,
        subject,
        text,
        ...(replyTo && { reply_to: replyTo }),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error('feedback: mail failed', res.status, await res.text());
  } catch (e) {
    console.error('feedback: mail failed', e);
  }
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 });
  }
  const { message, email, website, page, locale } = body ?? {};

  // 허니팟이 채워져 있으면 봇 — 조용히 성공으로 응답
  if (typeof website === 'string' && website.length > 0) {
    return NextResponse.json({ ok: true });
  }
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > MAX_MESSAGE) {
    return NextResponse.json({ error: 'invalid message' }, { status: 400 });
  }
  if (email !== undefined && (typeof email !== 'string' || email.length > 200)) {
    return NextResponse.json({ error: 'invalid email' }, { status: 400 });
  }

  const token = process.env.FEEDBACK_GITHUB_TOKEN;
  if (!token) {
    console.error('feedback: FEEDBACK_GITHUB_TOKEN not set');
    return NextResponse.json({ error: 'not configured' }, { status: 500 });
  }

  const trimmed = message.trim();
  const firstLine = trimmed.split('\n')[0];
  const title = `[피드백] ${firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine}`;
  const meta = [
    `- 페이지: ${typeof page === 'string' ? page.slice(0, 300) : '(unknown)'}`,
    `- 언어: ${typeof locale === 'string' ? locale.slice(0, 10) : '(unknown)'}`,
  ];
  // 아무나 쓰는 본문이라 @이름이 실제 멘션 알림으로 이어지지 않게 끊는다
  const issueBody = [trimmed, '', '---', ...meta].join('\n').replaceAll('@', '@\u200b');

  const res = await fetch(`https://api.github.com/repos/${REPO}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ title, body: issueBody }),
  });
  if (!res.ok) {
    console.error('feedback: GitHub issue creation failed', res.status, await res.text());
    return NextResponse.json({ error: 'upstream error' }, { status: 502 });
  }
  const issue = await res.json();

  const sender = typeof email === 'string' ? email.trim() : '';
  const mailBody = [trimmed, '', '---', `- 이메일: ${sender || '(미기재)'}`, ...meta, `- 이슈: ${issue.html_url}`].join('\n');
  // 형식이 틀린 주소를 답장 주소로 넣으면 발송이 거부될 수 있어 본문에만 남긴다
  await sendMail(title, mailBody, /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sender) ? sender : undefined);

  return NextResponse.json({ ok: true });
}
