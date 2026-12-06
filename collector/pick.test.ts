import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickOne } from './pick';

test('pickOne: 후보 하나·같은 가격 중복은 통과, 없으면 undefined', () => {
  assert.equal(pickOne('x', [{ price: 0.1, source: 'a' }])?.price, 0.1);
  assert.equal(pickOne('x', [{ price: 0.1, source: 'a' }, { price: 0.1, source: 'b' }])?.price, 0.1);
  assert.equal(pickOne('x', []), undefined);
});

test('pickOne: 가격이 다른 후보가 둘 이상이면 응답 형식 변경으로 보고 throw', () => {
  assert.throws(
    () => pickOne('aws/seoul gp3', [{ price: 0.0912, source: 'APN2-EBS:VolumeUsage.gp3' }, { price: 0.1824, source: 'APN2-EBS:VolumeUsage.X.gp3' }]),
    /aws\/seoul gp3 후보 2개 — 응답 형식 변경 의심: APN2-EBS:VolumeUsage\.gp3=\$0\.0912, APN2-EBS:VolumeUsage\.X\.gp3=\$0\.1824/,
  );
});
