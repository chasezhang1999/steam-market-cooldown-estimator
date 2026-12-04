'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SCRIPT_PATH = path.join(__dirname, 'steam-market-cooldown-estimator.user.js');
const api = require(SCRIPT_PATH);

test('油猴头部元信息完整且包含跨机自动更新地址', () => {
  const src = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.match(src, /@name\s+Steam 市场冷却后出手价预估/);
  assert.match(src, /@namespace\s+chase\.steam-market-cooldown-estimator/);
  assert.match(src, /@version\s+\d+\.\d+\.\d+/);
  assert.match(src, /@match\s+https:\/\/steamcommunity\.com\/market\/listings\/\*\/\*/);
  assert.match(
    src,
    /@updateURL\s+https:\/\/raw\.githubusercontent\.com\/chasezhang1999\/steam-market-cooldown-estimator\/main\/steam-market-cooldown-estimator\.user\.js/,
  );
  assert.match(
    src,
    /@downloadURL\s+https:\/\/raw\.githubusercontent\.com\/chasezhang1999\/steam-market-cooldown-estimator\/main\/steam-market-cooldown-estimator\.user\.js/,
  );
  // 确保纯语法合法
  assert.doesNotThrow(() => new Function(src));
});

test('Steam 精确手续费正向与反向换算对齐官方 Cgz1jbTQ.js', () => {
  // 真实挂单：eSports 2014 Summer Case unPrice=970, unFee=145 (48+97), total=1115
  const fwd = api.calcSteamBuyerPrice(970, 0.1, 0.05);
  assert.equal(fwd.sellerNet, 970);
  assert.equal(fwd.steamFee, 48);
  assert.equal(fwd.publisherFee, 97);
  assert.equal(fwd.buyerPays, 1115);

  const rev = api.calcSteamSellerNet(1115, 0.1, 0.05);
  assert.equal(rev.sellerNet, 970);
  assert.equal(rev.steamFee + rev.publisherFee, 145);
  assert.equal(rev.buyerPays, 1115);

  // 最低手续费 1 分底线：$0.01 净到手 -> $0.03 买家付
  const minFwd = api.calcSteamBuyerPrice(1, 0.1, 0.05);
  assert.equal(minFwd.buyerPays, 3);
  const minRev = api.calcSteamSellerNet(3, 0.1, 0.05);
  assert.equal(minRev.sellerNet, 1);

  // 整数币种（如日元/韩元 bWholeUnitsOnly=true，步长 100）
  const jpyStep = { floor: 100, increment: 100 };
  const jpyFwd = api.calcSteamBuyerPrice(100000, 0.1, 0.05, jpyStep); // ¥1000 净到手
  assert.equal(jpyFwd.steamFee, 5000);
  assert.equal(jpyFwd.publisherFee, 10000);
  assert.equal(jpyFwd.buyerPays, 115000);
  const jpyRev = api.calcSteamSellerNet(115000, 0.1, 0.05, jpyStep);
  assert.equal(jpyRev.sellerNet, 100000);
});

test('保本挂单价在全价格段严格满足扣税净到手 >= 买入价', () => {
  const samplePrices = [3, 10, 50, 100, 333, 895, 1115, 2592, 9999, 11147, 42846, 150000];
  for (const buy of samplePrices) {
    const be = api.calcBreakevenListing(buy, 0.1, 0.05);
    const netAtBe = api.calcSteamSellerNet(be.buyerPays, 0.1, 0.05);
    assert.ok(
      netAtBe.sellerNet >= buy,
      `buy=${buy}, be=${be.buyerPays}, net=${netAtBe.sellerNet}`,
    );
    // 挂低 1 分时净到手应 <= buy（确保保本价不过度虚高）
    if (be.buyerPays > 3) {
      const below = api.calcSteamSellerNet(be.buyerPays - 1, 0.1, 0.05);
      assert.ok(below.sellerNet <= buy, `buy=${buy}, belowNet=${below.sellerNet}`);
    }
  }
});

test('货币格式化与用户输入解析兼容多币种', () => {
  const usd = { strSymbol: '$', bSuffixSymbol: false, bSpaceForSymbol: false, bWholeUnitsOnly: false, strDecimalSymbol: '.', strThousandsSeparator: ',' };
  const cny = { strSymbol: '¥', bSuffixSymbol: false, bSpaceForSymbol: true, bWholeUnitsOnly: false, strDecimalSymbol: '.', strThousandsSeparator: ',' };
  const eur = { strSymbol: '€', bSuffixSymbol: true, bSpaceForSymbol: false, bWholeUnitsOnly: false, strDecimalSymbol: ',', strThousandsSeparator: '.' };
  const jpy = { strSymbol: '¥', bSuffixSymbol: false, bSpaceForSymbol: false, bWholeUnitsOnly: true, strDecimalSymbol: '.', strThousandsSeparator: ',' };

  assert.equal(api.formatMoneyMinor(1115, usd), '$11.15');
  assert.equal(api.formatMoneyMinor(123456, cny), '¥ 1,234.56');
  assert.equal(api.formatMoneyMinor(2592, eur), '25,92€');
  assert.equal(api.formatMoneyMinor(150000, jpy), '¥1,500');
  assert.equal(api.formatSignedMoneyMinor(-155, usd), '-$1.55');
  assert.equal(api.formatSignedMoneyMinor(65, usd), '+$0.65');

  assert.equal(api.parseUserPriceToMinor('$11.15', usd), 1115);
  assert.equal(api.parseUserPriceToMinor('1,234.56', cny), 123456);
  assert.equal(api.parseUserPriceToMinor('25,92', eur), 2592);
  assert.equal(api.parseUserPriceToMinor('abc', usd), null);
});

test('日线聚合去噪：抑制低量毛刺但不误伤高量真实波动', () => {
  const day0 = 20000 * 86400;
  const raw = [
    { time: day0, price_median: 10.0, purchases: 50 },
    { time: day0 + 86400, price_median: 10.0, purchases: 50 },
    { time: day0 + 2 * 86400, price_median: 99.0, purchases: 1 }, // 低量异常毛刺
    { time: day0 + 3 * 86400, price_median: 10.0, purchases: 50 },
    { time: day0 + 4 * 86400, price_median: 30.0, purchases: 80 }, // 高量真实暴涨
    { time: day0 + 5 * 86400, price_median: 10.0, purchases: 50 },
  ];
  const daily = api.buildDailySeries(raw);
  assert.equal(daily.length, 6);
  assert.equal(daily[2].price, 10.0, '单笔低量错价毛刺应被中值抑制');
  assert.equal(daily[4].price, 30.0, '高量真实波动不应被抹平');
});

test('冷却期模型：恒定横盘、持续上涨、求购 vs 直购、秒出 vs 挂卖与样本不足', () => {
  const baseDay = 20500;
  // 1) 120 天恒定 $10.00
  const flatPrices = Array.from({ length: 120 }, (_, i) => ({
    time: (baseDay + i) * 86400,
    price_median: 10.0,
    purchases: 20,
  }));
  const flatEst = api.estimateCooldownExit({
    rawPrices: flatPrices,
    orderbook: { amtMinSellOrder: 1000, amtMaxBuyOrder: 850 },
    cooldownDays: 7,
    exitMode: 'sell',
    publisherFeePct: 0.1,
  });
  assert.equal(flatEst.insufficient, false);
  assert.equal(flatEst.scenarios.p25.listMinor, 1000);
  assert.equal(flatEst.scenarios.p50.listMinor, 1000);
  assert.equal(flatEst.scenarios.p75.listMinor, 1000);
  assert.equal(flatEst.breakeven.buyerPays, 1150);
  assert.equal(flatEst.breakevenProb, 0);

  // 秒出模式按 maxBuy/minSell = 0.85 折算
  const flatInstant = api.estimateCooldownExit({
    rawPrices: flatPrices,
    orderbook: { amtMinSellOrder: 1000, amtMaxBuyOrder: 850 },
    cooldownDays: 7,
    exitMode: 'instant',
    publisherFeePct: 0.1,
  });
  assert.equal(flatInstant.scenarios.p50.listMinor, 850);

  // 2) 稳定波动行情：求购价买入应显著提升回本概率与预期盈利
  const wavePrices = Array.from({ length: 200 }, (_, i) => ({
    time: (baseDay + i) * 86400,
    price_median: 10.0 * (1 + 0.08 * Math.sin(i / 5)),
    purchases: 30,
  }));
  const directBuy = api.estimateCooldownExit({
    rawPrices: wavePrices,
    orderbook: { amtMinSellOrder: 1000, amtMaxBuyOrder: 820 },
    cooldownDays: 7,
    customBuyMinor: null,
  });
  const orderBuy = api.estimateCooldownExit({
    rawPrices: wavePrices,
    orderbook: { amtMinSellOrder: 1000, amtMaxBuyOrder: 820 },
    cooldownDays: 7,
    customBuyMinor: 821,
  });
  assert.ok(orderBuy.breakevenProb > directBuy.breakevenProb);
  assert.ok(orderBuy.scenarios.p50.profitMinor > directBuy.scenarios.p50.profitMinor);

  // 3) 卖一严重偏离近 7 天成交价时，自动标记 askDiverged 并锚定近 7 天 VWAP
  const diverged = api.estimateCooldownExit({
    rawPrices: flatPrices,
    orderbook: { amtMinSellOrder: 2500, amtMaxBuyOrder: 900 },
    cooldownDays: 7,
  });
  assert.equal(diverged.askDiverged, true);
  assert.equal(diverged.anchorSellMinor, 1000);

  // 4) 样本不足（仅 4 天数据）不抛错、不输出假区间、仍给出保本价
  const sparse = api.estimateCooldownExit({
    rawPrices: flatPrices.slice(0, 4),
    orderbook: { amtMinSellOrder: 1000, amtMaxBuyOrder: 900 },
    cooldownDays: 7,
  });
  assert.equal(sparse.insufficient, true);
  assert.equal(sparse.scenarios, null);
  assert.equal(sparse.breakeven.buyerPays, 1150);
});

test('SSR 数据解析（合成结构 + 本地真实 Steam 抓包样本）', () => {
  const mockSsr = {
    loaderData: [
      JSON.stringify({ steamid: '0' }),
      JSON.stringify({ filterConfig: { currency: { strSymbol: '¥', bWholeUnitsOnly: false, eCurrency: 23 } } }),
      JSON.stringify(true),
      JSON.stringify({
        appid: 730,
        bCommodity: true,
        initialSelectedBucketID: 'Test Case',
        listingQuery: { strItemName: 'G12345' },
        buckets: [{ bucket_id: 'Test Case', localized_name: '测试箱子', min_price: '7950', strPrice: '¥ 79.50' }],
      }),
    ],
    renderContext: {
      queryData: JSON.stringify({
        queries: [
          { queryKey: ['market', 'description', 730, 'Test Case'], state: { data: { market_marketable_restriction: 7 } } },
          { queryKey: ['market', 'orderbook', 730, 'Test Case'], state: { data: { amtMinSellOrder: 7950, amtMaxBuyOrder: 7100 } } },
          { queryKey: ['market', 'pricehistory', 730, 'Test Case'], state: { data: { ecurrency: 23, prices: [{ time: 1700000000, price_median: 79.5, purchases: 10 }] } } },
          { queryKey: ['market_item_search', {}], state: { data: { pages: [{ listings: [{ publisherFeePct: 0.1 }] }] } } },
        ],
      }),
    },
  };
  const parsed = api.parseSsrPayload(mockSsr);
  assert.equal(parsed.appid, 730);
  assert.equal(parsed.currencyCfg.strSymbol, '¥');
  assert.equal(parsed.publisherFeePct, 0.1);
  assert.equal(parsed.buckets.length, 1);
  assert.equal(api.resolveBucketCooldownDays(parsed.descriptions.get('Test Case'), 730), 7);

  // 若本地 TEMP 有真实抓包 HTML，一并端到端核验
  const caseHtmlPath = path.join(os.tmpdir(), 'steam_market_sample.html');
  if (fs.existsSync(caseHtmlPath)) {
    const html = fs.readFileSync(caseHtmlPath, 'utf8');
    const m = /<script[^>]+id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(m, '真实页面应包含 valve-ssr-data');
    const realParsed = api.parseSsrPayload(JSON.parse(m[1]));
    const bid = realParsed.initialSelectedBucketID;
    assert.equal(bid, 'eSports 2014 Summer Case');
    const est = api.estimateCooldownExit({
      rawPrices: realParsed.priceHistories.get(bid).prices,
      orderbook: realParsed.orderbooks.get(bid),
      cooldownDays: api.resolveBucketCooldownDays(realParsed.descriptions.get(bid), realParsed.appid),
      publisherFeePct: realParsed.publisherFeePct,
      currencyCfg: realParsed.currencyCfg,
    });
    assert.equal(est.insufficient, false);
    assert.equal(est.breakeven.buyerPays, 1281); // $11.15 买入 -> $12.81 挂单保本
    assert.ok(est.scenarios.p25.listMinor < est.scenarios.p50.listMinor);
    assert.ok(est.scenarios.p50.listMinor < est.scenarios.p75.listMinor);
  }

  const akHtmlPath = path.join(os.tmpdir(), 'steam_market_ak.html');
  if (fs.existsSync(akHtmlPath)) {
    const html = fs.readFileSync(akHtmlPath, 'utf8');
    const m = /<script[^>]+id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(m);
    const akParsed = api.parseSsrPayload(JSON.parse(m[1]));
    assert.ok(akParsed.buckets.length >= 8);
    // 纪念品略磨 0 条成交 -> 应安全降级为 insufficient
    const suv = api.estimateCooldownExit({
      rawPrices: akParsed.priceHistories.get('Souvenir AK-47 | Redline (Minimal Wear)').prices,
      bucketMinPriceMinor: 27822,
      cooldownDays: 7,
      publisherFeePct: akParsed.publisherFeePct,
      currencyCfg: akParsed.currencyCfg,
    });
    assert.equal(suv.insufficient, true);
    assert.ok(suv.breakeven.buyerPays > 27822);
  }
});
