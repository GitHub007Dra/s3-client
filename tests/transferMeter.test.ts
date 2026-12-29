import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TransferMeter } from '../src/renderer/services/transferMeter';

function createMeter(start = 0, total = 1000) {
  let now = 10_000;
  let tick: () => void;
  let cancellations = 0;
  const samples: { transferred: number; speed: number; progress: number }[] = [];
  const meter = new TransferMeter(start, total, sample => samples.push(sample), {
    now: () => now,
    every(ms, callback) {
      assert.equal(ms, 500);
      tick = callback;
      return () => { cancellations++; };
    },
  });
  return {
    meter, samples,
    cancellations: () => cancellations,
    update(time: number, bytes: number) {
      now = 10_000 + time;
      meter.update(bytes);
    },
    sample(time: number) {
      now = 10_000 + time;
      tick();
      return samples.at(-1)!;
    },
  };
}

test('续传起点计入进度，初始速度只计算本次已传字节并使用实际耗时', () => {
  const { update, sample, samples } = createMeter(600);
  update(100, 620);
  update(425, 700);
  assert.equal(samples.length, 0);
  assert.deepEqual(sample(500), { transferred: 700, progress: 70, speed: 200 });
  assert.deepEqual(sample(1250), { transferred: 700, progress: 70, speed: 80 });
});

test('延迟刷新时按实际传输时间取最近五秒，停顿后速度归零，进度保持不变', () => {
  const { update, sample } = createMeter();
  update(100, 100);
  update(600, 200);
  update(3000, 500);
  assert.equal(sample(5000).speed, 100);
  assert.equal(sample(5100).speed, 80);
  assert.equal(sample(7900).speed, 60);
  assert.deepEqual(sample(8000), { transferred: 500, progress: 50, speed: 0 });
  update(12_100, 750);
  assert.deepEqual(sample(12_500), { transferred: 750, progress: 75, speed: 50 });
});

test('忽略无效、重复或倒退的上报，累计值以总大小为上限', () => {
  const { update, sample } = createMeter();
  update(100, 250);
  for (const bytes of [NaN, Infinity, -1, 100, 250, 300.5]) update(200, bytes);
  assert.deepEqual(sample(500), { transferred: 250, progress: 25, speed: 500 });
  update(800, 1100);
  assert.deepEqual(sample(1000), { transferred: 1000, progress: 100, speed: 1000 });
  assert.equal(sample(5100).speed, 150);
});

test('空文件在完成确认前保持零进度', () => {
  const { update, sample } = createMeter(0, 0);
  update(100, 20);
  assert.deepEqual(sample(500), { transferred: 0, progress: 0, speed: 0 });
});

test('停止后忽略迟到的上报与回调，重复停止只释放一次计时器', () => {
  const { meter, update, sample, samples, cancellations } = createMeter();
  update(100, 100);
  assert.equal(meter.bytes, 100);
  meter.stop();
  meter.stop();
  update(200, 500);
  sample(500);
  assert.equal(meter.bytes, 100);
  assert.equal(cancellations(), 1);
  assert.equal(samples.length, 0);
});
