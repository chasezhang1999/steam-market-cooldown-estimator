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
  assert.match(src, /@version\s+0\.4\.0/);
  assert.match(src, /@match\s+https:\/\/steamcommunity\.com\/market\/listings\/\*\/\*/);
  assert.match(src, /@match\s+https:\/\/smis\.club\/\*/);
  assert.match(src, /@match\s+https:\/\/csqaq\.com\/\*/);
  assert.match(src, /@match\s+https:\/\/www\.csqaq\.com\/\*/);
  assert.match(src, /@grant\s+GM_addValueChangeListener/);
  assert.match(src, /@grant\s+GM_xmlhttpRequest/);
  assert.match(src, /@connect\s+open\.er-api\.com/);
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

test('smis.club 挂刀行情解析、LRU 缓存合并、查找与平台排序', () => {
  const sampleRow = {
    id: 3,
    appid: 730,
    game: 'csgo',
    cnName: '“医生”罗曼诺夫 | 军刀',
    hashName: "'The Doctor' Romanov | Sabre",
    buffId: 774774,
    uuypId: 822,
    c5Id: '553486494',
    igxeId: 651637,
    steamSellPrice: 66.19,
    steamBuyPrice: 56.28,
    buffSellPrice: 46.97,
    buffSellNum: 821,
    buffBuyPrice: 44.2,
    uuypSellPrice: 44.38,
    uuypSellNum: 1667,
    uuypBuyPrice: 43.9,
    c5SellPrice: 45.15,
    c5SellNum: 1150,
    c5BuyPrice: 0,
    igxeSellPrice: 48.82,
    igxeSellNum: 133,
    ecoSellPrice: 45.34,
    ecoSellNum: 1327,
    updateTime: '2026-12-05 00:08:24',
  };

  // /api/commodity/exchange
  const exItems = api.extractSmisItemsFromPayload('/api/commodity/exchange', { code: 200, data: [sampleRow] });
  assert.equal(exItems.length, 1);
  assert.equal(exItems[0].hashName, "'The Doctor' Romanov | Sabre");
  assert.equal(exItems[0].steamSellCny, 66.19);

  // /api/commodity/search
  const searchItems = api.extractSmisItemsFromPayload('/api/commodity/search', { code: 200, data: { items: [sampleRow] } });
  assert.equal(searchItems.length, 1);

  // /api/commodity/3
  const detailItems = api.extractSmisItemsFromPayload('/api/commodity/3', { code: 200, data: sampleRow });
  assert.equal(detailItems.length, 1);

  // 平台按在售价从低到高排序：悠悠 44.38 < C5 45.15 < ECO 45.34 < BUFF 46.97 < IGXE 48.82
  const sorted = api.getSortedSmisPlatforms(exItems[0]);
  assert.deepEqual(
    sorted.map(p => p.key),
    ['uuyp', 'c5', 'eco', 'buff', 'igxe'],
  );
  assert.match(sorted[0].url, /youpin898\.com.*templateId=822/);
  assert.match(sorted[3].url, /buff\.163\.com\/goods\/774774/);

  // 缓存合并 + 查找（hashName / 忽略大小写 / cnName）+ LRU 截断
  const { cache } = api.mergeSmisCache(null, exItems, 2, 1000);
  assert.ok(api.findSmisRecord(cache, "'The Doctor' Romanov | Sabre", null));
  assert.ok(api.findSmisRecord(cache, "'the doctor' romanov | sabre", null));
  assert.ok(api.findSmisRecord(cache, 'unknown_hash', '“医生”罗曼诺夫 | 军刀'));

  const extra1 = api.normalizeSmisItem({ hashName: 'Item A', buffSellPrice: 10 }, 2000);
  const extra2 = api.normalizeSmisItem({ hashName: 'Item B', buffSellPrice: 20 }, 3000);
  const res2 = api.mergeSmisCache(cache, [extra1], 2, 2000);
  const res3 = api.mergeSmisCache(res2.cache, [extra2], 2, 3000);
  assert.equal(res3.total, 2);
  assert.equal(api.findSmisRecord(res3.cache, "'The Doctor' Romanov | Sabre", null), null, '最旧缓存应按 LRU 淘汰');
  assert.ok(api.findSmisRecord(res3.cache, 'Item B', null));
});

test('挂刀折率计算与跨币种汇率换算（CNY 直算 + USD 隐含汇率）', () => {
  const cnyCfg = { eCurrency: 23, strSymbol: '¥', bWholeUnitsOnly: false };
  const usdCfg = { eCurrency: 1, strSymbol: '$', bWholeUnitsOnly: false };
  const smisRec = { steamSellCny: 80.8, platforms: { buff: { sell: 53.5 } } };

  // CNY 钱包：1:1 无换算
  const fxCny = api.resolveFxCnyPerWallet(cnyCfg, smisRec, 8080);
  assert.equal(fxCny.fx, 1);
  assert.equal(fxCny.implied, false);
  assert.equal(api.convertCnyToWalletMinor(53.5, fxCny.fx), 5350);

  // 挂刀站隐含汇率兜底（无实时汇率表时）
  const fxUsd = api.resolveFxCnyPerWallet(usdCfg, smisRec, 1115, null);
  assert.equal(fxUsd.source, 'smis');
  assert.equal(fxUsd.implied, true);
  assert.ok(Math.abs(fxUsd.fx - 80.8 / 11.15) < 1e-6);
  const buyUsdMinor = api.convertCnyToWalletMinor(53.5, fxUsd.fx);
  assert.equal(buyUsdMinor, 738);

  // 实时汇率表优先（open.er-api.com 格式：rates[code] = 1 CNY 对应外币数）
  const fxCache = { rates: { USD: 1 / 6.6734, HKD: 1 / 0.8519, JPY: 1 / 0.0415, UAH: 1 / 0.1472 }, updatedUtc: 'Fri, 04 Dec 2026' };
  const fxMarketUsd = api.resolveFxCnyPerWallet(usdCfg, smisRec, 1115, fxCache);
  assert.equal(fxMarketUsd.source, 'market');
  assert.equal(fxMarketUsd.code, 'USD');
  assert.ok(Math.abs(fxMarketUsd.fx - 6.6734) < 1e-4);

  const hkdCfg = { eCurrency: 29, strSymbol: 'HK$', bWholeUnitsOnly: false };
  const jpyCfg = { eCurrency: 8, strSymbol: '¥', bWholeUnitsOnly: true };
  assert.equal(api.resolveSteamCurrencyCode(hkdCfg), 'HKD');
  assert.equal(api.resolveSteamCurrencyCode(jpyCfg), 'JPY');
  assert.equal(api.isCnyCurrency(jpyCfg), false);
  assert.equal(api.formatCnyFromWalletMinor(1115, 6.6734), '¥74.41');
  assert.equal(api.formatSignedCnyFromWalletMinor(-176, 6.6734), '-¥11.75');

  // 挂刀折率在 CNY 和 USD 钱包下应高度一致（均为 ~0.761 折）
  const baseDay = 20500;
  const flatCny = Array.from({ length: 120 }, (_, i) => ({ time: (baseDay + i) * 86400, price_median: 80.8, purchases: 30 }));
  const flatUsd = Array.from({ length: 120 }, (_, i) => ({ time: (baseDay + i) * 86400, price_median: 11.15, purchases: 30 }));

  const estCny = api.estimateCooldownExit({
    rawPrices: flatCny,
    orderbook: { amtMinSellOrder: 8080, amtMaxBuyOrder: 7000 },
    customBuyMinor: 5350,
    cooldownDays: 7,
    currencyCfg: cnyCfg,
  });
  const estUsd = api.estimateCooldownExit({
    rawPrices: flatUsd,
    orderbook: { amtMinSellOrder: 1115, amtMaxBuyOrder: 966 },
    customBuyMinor: buyUsdMinor,
    cooldownDays: 7,
    currencyCfg: usdCfg,
  });

  assert.ok(Math.abs(estCny.staticRatio - 5350 / 7027) < 0.002);
  assert.ok(Math.abs(estCny.scenarios.p50.discountRatio - estUsd.scenarios.p50.discountRatio) < 0.003);

  // 北京时间更新时间相对时长解析
  const nowMs = Date.parse('2026-12-05T00:15:24+08:00');
  const fresh = api.formatRelativeAge('2026-12-05 00:08:24', 0, nowMs);
  assert.equal(fresh.text, '7分钟前');
  assert.equal(fresh.stale, false);
  const stale = api.formatRelativeAge('2026-12-04 22:08:24', 0, nowMs);
  assert.equal(stale.text, '2小时前');
  assert.equal(stale.stale, true);
});

test('csqaq.com 挂刀列表与单品详情解析，以及与 smis.club 的多源合并/过期淘汰', () => {
  const csqaqRow = {
    id: 17041,
    buff_id: 928561,
    buff_sell_price: 1.35,
    buff_sell_num: 160,
    buff_buy_price: 1.2,
    steam_sell_price: 2.38,
    steam_buy_price: 2.22,
    market_hash_name: 'Sticker | Grim (Holo) | Paris 2023',
    name: '印花 | Grim（全息）| 2023年巴黎锦标赛',
    yyyp_id: 104088,
    yyyp_sell_price: 1.3,
    yyyp_sell_num: 145,
    yyyp_buy_price: 1,
  };

  // 1) /proxies/api/v1/info/exchange_detail
  const ex = api.extractCsqaqItemsFromPayload('/proxies/api/v1/info/exchange_detail', { code: 200, data: [csqaqRow] });
  assert.equal(ex.length, 1);
  assert.equal(ex[0].source, 'csqaq');
  assert.equal(ex[0].csqaqId, '17041');
  assert.equal(ex[0].hashName, 'Sticker | Grim (Holo) | Paris 2023');
  assert.equal(ex[0].steamSellCny, 2.38);

  const sorted = api.getSortedSmisPlatforms(ex[0]);
  assert.deepEqual(sorted.map(p => p.key), ['uuyp', 'buff']);
  assert.match(sorted[0].url, /youpin898\.com.*templateId=104088/);
  assert.match(sorted[1].url, /buff\.163\.com\/goods\/928561/);

  // 2) /proxies/api/v1/info/good（使用 yyyp_steam_price 兜底）
  const detail = api.extractCsqaqItemsFromPayload('/proxies/api/v1/info/good', {
    code: 200,
    data: {
      goods_info: {
        id: 17041,
        market_hash_name: 'Sticker | Grim (Holo) | Paris 2023',
        name: '印花 | Grim（全息）| 2023年巴黎锦标赛',
        buff_id: 928561,
        buff_sell_price: 1.32,
        yyyp_id: 104088,
        yyyp_sell_price: 1.28,
        yyyp_steam_price: 2.21,
      },
    },
  });
  assert.equal(detail.length, 1);
  assert.equal(detail[0].steamSellCny, 2.21);

  // 3) 多源合并：smis 先同步（含 C5/BUFF），1 小时后 csqaq 更新 BUFF/悠悠 -> 保留两站 ID 并合并 C5
  const t0 = 1_700_000_000_000;
  const smisItem = api.normalizeSmisItem({
    id: 99,
    hashName: 'Sticker | Grim (Holo) | Paris 2023',
    cnName: '印花 | Grim（全息）| 2023年巴黎锦标赛',
    buffSellPrice: 1.40,
    c5SellPrice: 1.38,
    steamSellPrice: 2.35,
  }, t0);
  const { cache: c1 } = api.mergeSmisCache(null, [smisItem], 800, t0);
  const { cache: c2 } = api.mergeSmisCache(c1, ex, 800, t0 + 3600 * 1000);
  const merged = api.findSmisRecord(c2, 'Sticker | Grim (Holo) | Paris 2023', null);
  assert.equal(merged.smisId, '99');
  assert.equal(merged.csqaqId, '17041');
  assert.equal(merged.source, 'csqaq');
  assert.equal(merged.platforms.buff.sell, 1.35);
  assert.equal(merged.platforms.uuyp.sell, 1.3);
  assert.equal(merged.platforms.c5.sell, 1.38, '6 小时内应保留另一站补充的 C5 价');

  // 4) 超过 6 小时后再由 csqaq 刷新 -> 旧站过期的 C5 价不再保留，防止混入过期旧价
  const { cache: c3 } = api.mergeSmisCache(c1, ex, 800, t0 + 8 * 3600 * 1000);
  const refreshed = api.findSmisRecord(c3, 'Sticker | Grim (Holo) | Paris 2023', null);
  assert.equal(refreshed.platforms.c5, undefined, '超过 6 小时旧站平台价应淘汰');
  assert.equal(refreshed.platforms.uuyp.sell, 1.3);
});
