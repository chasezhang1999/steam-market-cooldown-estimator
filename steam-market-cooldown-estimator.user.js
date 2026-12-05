// ==UserScript==
// @name         Steam 市场冷却后出手价预估
// @namespace    chase.steam-market-cooldown-estimator
// @version      0.4.0
// @description  在 Steam 社区市场物品页嵌入紧凑估算面板：结合挂刀行情站（smis.club / csqaq.com）外网平台买入价、实时人民币汇率换算与 Steam 历史 N 天滚动收益分位数，估算冷却后保守/中性/乐观出手价、扣税净到手、实际挂刀折率与保本挂单价。
// @author       Chase
// @license      MIT
// @match        https://steamcommunity.com/market/listings/*/*
// @match        https://smis.club/*
// @match        https://csqaq.com/*
// @match        https://www.csqaq.com/*
// @icon         https://steamcommunity.com/favicon.ico
// @updateURL    https://raw.githubusercontent.com/chasezhang1999/steam-market-cooldown-estimator/main/steam-market-cooldown-estimator.user.js
// @downloadURL  https://raw.githubusercontent.com/chasezhang1999/steam-market-cooldown-estimator/main/steam-market-cooldown-estimator.user.js
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      open.er-api.com
// @noframes
// ==/UserScript==

/*
 * 模块结构：
 *   1. Steam 精确手续费与货币格式化（对齐 Steam 官方 Cgz1jbTQ.js）
 *   2. 历史成交聚合与冷却期出手价统计模型（指数加权实证分位数 + 挂刀折率）
 *   3. 挂刀行情站（smis.club）数据结构标准化、跨币种汇率换算与本地 LRU 缓存
 *   4. smis.club 侧：无感缓存页面正常展示的各平台买入价 + #smce_q 自动填词搜索
 *   5. Steam 市场侧：新版 SSR 读取 + fetch/history 拦截 + GM 跨页实时同步 + Shadow DOM 紧凑面板
 */

(function () {
  'use strict';

  const IS_NODE_TEST = typeof module !== 'undefined' && typeof module.exports === 'object' && typeof window === 'undefined';
  const PAGE_WIN = IS_NODE_TEST ? null : (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);

  if (!IS_NODE_TEST && PAGE_WIN.top !== PAGE_WIN.self) return;

  const VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) || '0.4.0';
  const STORAGE_KEY = 'smce_prefs_v1';
  const SMIS_CACHE_KEY = 'smce_smis_cache_v1';
  const FX_CACHE_KEY = 'smce_fx_cache_v1';
  const FX_API_URL = 'https://open.er-api.com/v6/latest/CNY';
  const FX_TTL_MS = 6 * 3600 * 1000;
  const SMIS_MAX_CACHE = 800;
  const ACTION_HEADER = 'x-valve-request-type';
  const DEFAULT_STEAM_FEE = 0.05;
  const DEFAULT_PUBLISHER_FEE = 0.10;
  const COOLDOWN_PRESETS = [7, 8, 14, 30];
  const FEE_EPS = 1e-5;

  const STEAM_CURRENCY_CODES = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 4: 'CHF', 5: 'RUB', 6: 'PLN', 7: 'BRL',
    8: 'JPY', 9: 'NOK', 10: 'IDR', 11: 'MYR', 12: 'PHP', 13: 'SGD', 14: 'THB',
    15: 'VND', 16: 'KRW', 17: 'TRY', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'AUD',
    22: 'NZD', 23: 'CNY', 24: 'INR', 25: 'CLP', 26: 'PEN', 27: 'COP', 28: 'ZAR',
    29: 'HKD', 30: 'TWD', 31: 'SAR', 32: 'AED', 34: 'ARS', 35: 'ILS', 37: 'KZT',
    38: 'KWD', 39: 'QAR', 40: 'CRC', 41: 'UYU',
  };

  const SYMBOL_TO_CURRENCY = {
    '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', 'HK$': 'HKD', 'NT$': 'TWD',
    '₴': 'UAH', '₸': 'KZT', '₽': 'RUB', '₩': 'KRW', 'S$': 'SGD', 'C$': 'CAD', 'A$': 'AUD',
  };

  const SMIS_PLATFORMS = [
    { key: 'buff', label: 'BUFF', sellField: 'buffSellPrice', buyField: 'buffBuyPrice', numField: 'buffSellNum', idField: 'buffId' },
    { key: 'uuyp', label: '悠悠', sellField: 'uuypSellPrice', buyField: 'uuypBuyPrice', numField: 'uuypSellNum', idField: 'uuypId' },
    { key: 'c5', label: 'C5', sellField: 'c5SellPrice', buyField: 'c5BuyPrice', numField: 'c5SellNum', idField: 'c5Id' },
    { key: 'igxe', label: 'IGXE', sellField: 'igxeSellPrice', buyField: 'igxeBuyPrice', numField: 'igxeSellNum', idField: 'igxeId' },
    { key: 'eco', label: 'ECO', sellField: 'ecoSellPrice', buyField: 'ecoBuyPrice', numField: 'ecoSellNum', idField: 'ecoId' },
  ];

  const CSQAQ_PLATFORMS = [
    { key: 'buff', label: 'BUFF', sellField: 'buff_sell_price', buyField: 'buff_buy_price', numField: 'buff_sell_num', idField: 'buff_id' },
    { key: 'uuyp', label: '悠悠', sellField: 'yyyp_sell_price', buyField: 'yyyp_buy_price', numField: 'yyyp_sell_num', idField: 'yyyp_id' },
    { key: 'c5', label: 'C5', sellField: 'c5_sell_price', buyField: 'c5_buy_price', numField: 'c5_sell_num', idField: 'c5_id' },
    { key: 'igxe', label: 'IGXE', sellField: 'igxe_sell_price', buyField: 'igxe_buy_price', numField: 'igxe_sell_num', idField: 'igxe_id' },
    { key: 'eco', label: 'ECO', sellField: 'eco_sell_price', buyField: 'eco_buy_price', numField: 'eco_sell_num', idField: 'eco_id' },
  ];

  const STALE_MERGE_MS = 6 * 3600 * 1000;

  /* ========================= 1. Steam 精确手续费与格式化 ========================= */

  function roundToIncrement(value, increment, ceilMode) {
    if (increment <= 1) return Math.max(value, 1);
    const ratio = value / increment;
    const sign = ratio < 0 ? -1 : 1;
    const abs = Math.abs(ratio);
    const rounded = sign * (ceilMode ? Math.ceil(abs) : Math.floor(abs + 0.5)) * increment;
    return Math.max(rounded, increment);
  }

  function clampStep(value, floor, increment, ceilMode) {
    if (value <= floor) return floor;
    return roundToIncrement(value, increment, ceilMode);
  }

  function getCurrencyStep(currencyCfg) {
    const whole = Boolean(currencyCfg?.bWholeUnitsOnly);
    return {
      floor: whole ? 100 : 1,
      increment: whole ? 100 : 1,
    };
  }

  function isCnyCurrency(currencyCfg) {
    if (!currencyCfg) return false;
    if (Number(currencyCfg.eCurrency) === 23) return true;
    const sym = String(currencyCfg.strSymbol || '').trim();
    return (sym === '¥' || sym === '￥' || sym === 'CN¥') && !currencyCfg.bWholeUnitsOnly;
  }

  function resolveSteamCurrencyCode(currencyCfg) {
    if (!currencyCfg) return 'USD';
    const byId = STEAM_CURRENCY_CODES[Number(currencyCfg.eCurrency)];
    if (byId) return byId;
    if (isCnyCurrency(currencyCfg)) return 'CNY';
    const sym = String(currencyCfg.strSymbol || '').trim();
    if (sym === '¥' && currencyCfg.bWholeUnitsOnly) return 'JPY';
    return SYMBOL_TO_CURRENCY[sym] || 'USD';
  }

  function calcSteamBuyerPrice(sellerNetMinor, publisherFeePct = DEFAULT_PUBLISHER_FEE, steamFeePct = DEFAULT_STEAM_FEE, step = { floor: 1, increment: 1 }) {
    const { floor, increment } = step;
    if (!Number.isFinite(sellerNetMinor) || sellerNetMinor <= 0) {
      return { sellerNet: 0, steamFee: 0, publisherFee: 0, buyerPays: 0 };
    }
    const base = clampStep(Math.round(sellerNetMinor), floor, increment, true);
    const pubFee = publisherFeePct > FEE_EPS ? clampStep(Math.trunc(base * publisherFeePct), floor, increment, false) : 0;
    const steamFee = steamFeePct > FEE_EPS ? clampStep(Math.trunc(base * steamFeePct), floor, increment, false) : 0;
    return {
      sellerNet: base,
      steamFee,
      publisherFee: pubFee,
      buyerPays: base + steamFee + pubFee,
    };
  }

  function calcSteamSellerNet(buyerPaysMinor, publisherFeePct = DEFAULT_PUBLISHER_FEE, steamFeePct = DEFAULT_STEAM_FEE, step = { floor: 1, increment: 1 }) {
    const { floor, increment } = step;
    if (!Number.isFinite(buyerPaysMinor) || buyerPaysMinor <= 0) {
      return { sellerNet: 0, steamFee: 0, publisherFee: 0, buyerPays: 0 };
    }
    const target = Math.round(buyerPaysMinor);
    const minFees = (steamFeePct > FEE_EPS ? floor : 0) + (publisherFeePct > FEE_EPS ? floor : 0);
    if (target <= floor + minFees) {
      return calcSteamBuyerPrice(floor, publisherFeePct, steamFeePct, step);
    }
    const maxBase = target - minFees;
    const estBase = Math.min(Math.trunc(target / (1 + steamFeePct + publisherFeePct)), maxBase);
    let res = calcSteamBuyerPrice(Math.max(floor, estBase), publisherFeePct, steamFeePct, step);

    for (let i = 0; i < 4 && res.buyerPays !== target; i++) {
      if (res.buyerPays < target) {
        const next = calcSteamBuyerPrice(res.sellerNet + increment, publisherFeePct, steamFeePct, step);
        if (next.buyerPays > target) break;
        res = next;
      } else {
        if (res.sellerNet - increment < floor) break;
        res = calcSteamBuyerPrice(res.sellerNet - increment, publisherFeePct, steamFeePct, step);
      }
    }
    return res.sellerNet < floor ? calcSteamBuyerPrice(floor, publisherFeePct, steamFeePct, step) : res;
  }

  function calcBreakevenListing(buyMinor, publisherFeePct = DEFAULT_PUBLISHER_FEE, steamFeePct = DEFAULT_STEAM_FEE, step = { floor: 1, increment: 1 }) {
    if (!Number.isFinite(buyMinor) || buyMinor <= 0) {
      return { sellerNet: 0, steamFee: 0, publisherFee: 0, buyerPays: 0 };
    }
    return calcSteamBuyerPrice(Math.round(buyMinor), publisherFeePct, steamFeePct, step);
  }

  function formatMoneyMinor(minor, currencyCfg) {
    if (!Number.isFinite(minor)) return '--';
    const cfg = currencyCfg || {
      strSymbol: '$',
      bSuffixSymbol: false,
      bSpaceForSymbol: false,
      bWholeUnitsOnly: false,
      strDecimalSymbol: '.',
      strThousandsSeparator: ',',
    };
    const neg = minor < 0;
    const absMajor = Math.abs(minor) / 100;
    const fixed = cfg.bWholeUnitsOnly ? Math.round(absMajor).toString() : absMajor.toFixed(2);
    const parts = fixed.split('.');
    const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, cfg.strThousandsSeparator || ',');
    const numStr = parts.length > 1 ? `${intPart}${cfg.strDecimalSymbol || '.'}${parts[1]}` : intPart;
    const space = cfg.bSpaceForSymbol ? ' ' : '';
    const sym = cfg.strSymbol || '$';
    const core = cfg.bSuffixSymbol ? `${numStr}${space}${sym}` : `${sym}${space}${numStr}`;
    return neg ? `-${core}` : core;
  }

  function formatCnyMajor(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return '--';
    return `¥${amount.toFixed(2)}`;
  }

  function formatCnyFromWalletMinor(walletMinor, fxCnyPerWallet) {
    if (!Number.isFinite(walletMinor) || !Number.isFinite(fxCnyPerWallet) || fxCnyPerWallet <= 0) return '--';
    const val = (walletMinor / 100) * fxCnyPerWallet;
    const neg = val < 0;
    const fixed = Math.abs(val).toFixed(2);
    const [intPart, decPart] = fixed.split('.');
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${neg ? '-' : ''}¥${grouped}.${decPart}`;
  }

  function formatSignedCnyFromWalletMinor(walletMinor, fxCnyPerWallet) {
    if (!Number.isFinite(walletMinor) || !Number.isFinite(fxCnyPerWallet) || fxCnyPerWallet <= 0) return '--';
    const core = formatCnyFromWalletMinor(Math.abs(walletMinor), fxCnyPerWallet);
    if (walletMinor > 0) return `+${core}`;
    if (walletMinor < 0) return `-${core}`;
    return core;
  }

  function formatSignedMoneyMinor(minor, currencyCfg) {
    if (!Number.isFinite(minor)) return '--';
    const formatted = formatMoneyMinor(Math.abs(minor), currencyCfg);
    if (minor > 0) return `+${formatted}`;
    if (minor < 0) return `-${formatted}`;
    return formatted;
  }

  function formatPct(ratio, signed = true) {
    if (!Number.isFinite(ratio)) return '--';
    const val = (ratio * 100).toFixed(1);
    if (signed && ratio > 0) return `+${val}%`;
    return `${val}%`;
  }

  function formatDiscountRatio(ratio) {
    if (!Number.isFinite(ratio) || ratio <= 0) return '--';
    return `${ratio.toFixed(3)} 折`;
  }

  function parseUserPriceToMinor(text, currencyCfg) {
    if (text == null) return null;
    const cleaned = String(text)
      .replace(/[^\d.,-]/g, '')
      .trim();
    if (!cleaned) return null;
    const dec = currencyCfg?.strDecimalSymbol || '.';
    let normalized = cleaned;
    if (dec === ',' && cleaned.includes(',') && !cleaned.includes('.')) {
      normalized = cleaned.replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
    const num = Number.parseFloat(normalized);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.round(num * 100);
  }

  /* ========================= 2. 挂刀行情站（smis.club）数据标准化与缓存 ========================= */

  function posNum(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
  }

  function normalizeSmisItem(raw, syncedAt = Date.now()) {
    if (!raw || typeof raw !== 'object') return null;
    const hashName = typeof raw.hashName === 'string' ? raw.hashName.trim() : '';
    const cnName = typeof raw.cnName === 'string' ? raw.cnName.trim() : '';
    if (!hashName) return null;

    const platforms = {};
    let platCount = 0;
    for (const p of SMIS_PLATFORMS) {
      const sell = posNum(raw[p.sellField]);
      if (sell != null) {
        const buy = posNum(raw[p.buyField]);
        const numRaw = Number(raw[p.numField]);
        platforms[p.key] = {
          sell,
          buy,
          num: Number.isFinite(numRaw) && numRaw >= 0 ? Math.round(numRaw) : null,
          id: raw[p.idField] != null ? String(raw[p.idField]) : null,
        };
        platCount += 1;
      }
    }
    if (platCount === 0) return null;

    return {
      id: raw.id != null ? String(raw.id) : null,
      smisId: raw.id != null ? String(raw.id) : null,
      csqaqId: null,
      source: 'smis',
      appid: Number(raw.appid) || 730,
      game: typeof raw.game === 'string' ? raw.game : 'csgo',
      hashName,
      cnName,
      steamSellCny: posNum(raw.steamSellPrice),
      steamBuyCny: posNum(raw.steamBuyPrice),
      updateTime: typeof raw.updateTime === 'string' ? raw.updateTime : null,
      syncedAt,
      platforms,
    };
  }

  function normalizeCsqaqItem(raw, syncedAt = Date.now()) {
    if (!raw || typeof raw !== 'object') return null;
    const hashName = typeof raw.market_hash_name === 'string' ? raw.market_hash_name.trim() : '';
    const cnName = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!hashName) return null;

    const platforms = {};
    let platCount = 0;
    for (const p of CSQAQ_PLATFORMS) {
      const sell = posNum(raw[p.sellField]);
      if (sell != null) {
        const buy = posNum(raw[p.buyField]);
        const numRaw = Number(raw[p.numField]);
        platforms[p.key] = {
          sell,
          buy,
          num: Number.isFinite(numRaw) && numRaw >= 0 ? Math.round(numRaw) : null,
          id: raw[p.idField] != null ? String(raw[p.idField]) : null,
        };
        platCount += 1;
      }
    }
    if (platCount === 0) return null;

    return {
      id: null,
      smisId: null,
      csqaqId: raw.id != null ? String(raw.id) : null,
      source: 'csqaq',
      appid: Number(raw.appid) || 730,
      game: 'csgo',
      hashName,
      cnName,
      steamSellCny: posNum(raw.steam_sell_price) ?? posNum(raw.yyyp_steam_price),
      steamBuyCny: posNum(raw.steam_buy_price),
      updateTime: typeof raw.updated_at === 'string' ? raw.updated_at : null,
      syncedAt,
      platforms,
    };
  }

  function extractCsqaqItemsFromPayload(urlPath, payload) {
    if (!payload || typeof payload !== 'object') return [];
    const data = payload.data;
    if (!data) return [];
    if (!/\/proxies\/api\/v1\/info\//.test(urlPath)) return [];

    // 单品详情：/proxies/api/v1/info/good?id=...
    if (data.goods_info && typeof data.goods_info === 'object') {
      const one = normalizeCsqaqItem(data.goods_info);
      return one ? [one] : [];
    }
    // 挂刀列表、榜单、饰品分页
    let arr = null;
    if (Array.isArray(data)) arr = data;
    else if (Array.isArray(data.data)) arr = data.data;
    else if (Array.isArray(data.list)) arr = data.list;
    else if (Array.isArray(data.items)) arr = data.items;
    if (!arr) return [];
    return arr.map(x => normalizeCsqaqItem(x)).filter(Boolean);
  }

  function extractSmisItemsFromPayload(urlPath, payload) {
    if (!payload || typeof payload !== 'object') return [];
    const data = payload.data;
    if (!data) return [];

    if (/\/api\/commodity\/(?:exchange|rank)(?:$|\?)/.test(urlPath)) {
      const arr = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : [];
      return arr.map(x => normalizeSmisItem(x)).filter(Boolean);
    }
    if (/\/api\/commodity\/search(?:$|\?)/.test(urlPath)) {
      const arr = Array.isArray(data.items) ? data.items : Array.isArray(data) ? data : [];
      return arr.map(x => normalizeSmisItem(x)).filter(Boolean);
    }
    if (/\/api\/commodity\/\d+(?:$|\?)/.test(urlPath)) {
      const one = normalizeSmisItem(data);
      return one ? [one] : [];
    }
    return [];
  }

  function mergeSmisCache(existingCache, normalizedItems, maxItems = SMIS_MAX_CACHE, nowMs = Date.now()) {
    const items = existingCache && typeof existingCache.items === 'object' && existingCache.items ? { ...existingCache.items } : {};
    let addedOrUpdated = 0;
    for (const rec of normalizedItems) {
      if (!rec?.hashName) continue;
      const prev = items[rec.hashName];
      // 若旧缓存距今不超过 6 小时，合并保留多源平台（如 smis 的 C5/IGXE + csqaq 的最新 BUFF/悠悠）；超时则以新同步为准防止混入过期旧价
      if (prev && prev.platforms) {
        const keepOldPlats = prev.syncedAt && nowMs - prev.syncedAt <= STALE_MERGE_MS;
        const mergedPlats = keepOldPlats ? { ...prev.platforms } : {};
        for (const [k, v] of Object.entries(rec.platforms)) {
          mergedPlats[k] = { ...(prev.platforms[k] || {}), ...v, id: v.id || prev.platforms[k]?.id || null };
        }
        const smisId = rec.smisId || prev.smisId || (prev.source !== 'csqaq' ? prev.id : null) || null;
        const csqaqId = rec.csqaqId || prev.csqaqId || null;
        items[rec.hashName] = {
          ...prev,
          ...rec,
          id: smisId,
          smisId,
          csqaqId,
          source: rec.source || prev.source || 'smis',
          cnName: rec.cnName || prev.cnName || '',
          steamSellCny: rec.steamSellCny ?? (keepOldPlats ? prev.steamSellCny : null),
          steamBuyCny: rec.steamBuyCny ?? (keepOldPlats ? prev.steamBuyCny : null),
          updateTime: rec.updateTime || (rec.source === prev.source ? prev.updateTime : null),
          platforms: mergedPlats,
          syncedAt: nowMs,
        };
      } else {
        items[rec.hashName] = { ...rec, syncedAt: nowMs };
      }
      addedOrUpdated += 1;
    }

    const keys = Object.keys(items);
    if (keys.length > maxItems) {
      keys.sort((a, b) => (items[b]?.syncedAt || 0) - (items[a]?.syncedAt || 0));
      const trimmed = {};
      for (let i = 0; i < maxItems; i++) trimmed[keys[i]] = items[keys[i]];
      return { cache: { version: 1, updatedAt: nowMs, items: trimmed }, count: addedOrUpdated, total: maxItems };
    }
    return { cache: { version: 1, updatedAt: nowMs, items }, count: addedOrUpdated, total: keys.length };
  }

  function findSmisRecord(cache, bucketId, localizedName) {
    const items = cache?.items;
    if (!items || typeof items !== 'object') return null;
    if (bucketId && items[bucketId]) return items[bucketId];
    const targetHash = bucketId ? String(bucketId).trim().toLowerCase() : '';
    const targetCn = localizedName ? String(localizedName).trim() : '';
    for (const key of Object.keys(items)) {
      const rec = items[key];
      if (!rec) continue;
      if (targetHash && rec.hashName && rec.hashName.toLowerCase() === targetHash) return rec;
      if (targetCn && rec.cnName && rec.cnName === targetCn) return rec;
    }
    return null;
  }

  function getSortedSmisPlatforms(record) {
    if (!record?.platforms) return [];
    const list = [];
    for (const meta of SMIS_PLATFORMS) {
      const entry = record.platforms[meta.key];
      if (entry && entry.sell > 0) {
        list.push({
          key: meta.key,
          label: meta.label,
          sellCny: entry.sell,
          buyCny: entry.buy ?? null,
          num: entry.num ?? null,
          id: entry.id ?? null,
          url: buildPlatformItemUrl(meta.key, record, entry),
        });
      }
    }
    list.sort((a, b) => a.sellCny - b.sellCny);
    return list;
  }

  function buildPlatformItemUrl(platKey, record, entry) {
    const id = entry?.id;
    if (!id) return null;
    if (platKey === 'buff') return `https://buff.163.com/goods/${id}`;
    if (platKey === 'uuyp') return `https://www.youpin898.com/market/goods-list?listType=10&gameId=${record.appid || 730}&templateId=${id}`;
    if (platKey === 'c5') return `https://www.c5game.com/${record.game || 'csgo'}/${id}/${encodeURIComponent(record.cnName || record.hashName)}/sell`;
    if (platKey === 'igxe') return `https://www.igxe.cn/product/${record.appid || 730}/${id}`;
    return null;
  }

  /**
   * 计算人民币与当前 Steam 钱包币种的换算系数（1 钱包主单位 = fx 人民币）。
   * 优先级：
   *   1) CNY 钱包恒为 1.0；
   *   2) 实时公开汇率表（open.er-api.com，6 小时本地缓存）；
   *   3) 兜底：挂刀站 smis.steamSellCny / Steam 实时卖一价反算隐含汇率。
   */
  function resolveFxCnyPerWallet(currencyCfg, smisRecord, steamMinSellMinor, fxCache = null) {
    if (isCnyCurrency(currencyCfg)) return { fx: 1, source: 'native', code: 'CNY', implied: false, updatedAt: null };
    const code = resolveSteamCurrencyCode(currencyCfg);
    const ratePerCny = Number(fxCache?.rates?.[code]);
    if (Number.isFinite(ratePerCny) && ratePerCny > 0) {
      const fx = 1 / ratePerCny;
      if (Number.isFinite(fx) && fx >= 0.0001 && fx <= 500) {
        return { fx, source: 'market', code, implied: false, updatedAt: fxCache.updatedUtc || null };
      }
    }
    if (smisRecord?.steamSellCny > 0 && steamMinSellMinor > 0) {
      const steamWalletMajor = steamMinSellMinor / 100;
      const fx = smisRecord.steamSellCny / steamWalletMajor;
      if (Number.isFinite(fx) && fx >= 0.0001 && fx <= 500) {
        return { fx, source: 'smis', code, implied: true, updatedAt: smisRecord.updateTime || null };
      }
    }
    return { fx: null, source: null, code, implied: false, updatedAt: null };
  }

  function convertCnyToWalletMinor(cnyAmount, fxCnyPerWallet, step = { floor: 1, increment: 1 }) {
    if (!Number.isFinite(cnyAmount) || cnyAmount <= 0 || !Number.isFinite(fxCnyPerWallet) || fxCnyPerWallet <= 0) {
      return null;
    }
    const rawMinor = Math.round((cnyAmount / fxCnyPerWallet) * 100);
    return clampStep(rawMinor, step.floor, step.increment, false);
  }

  function formatRelativeAge(updateTimeStr, syncedAtMs, nowMs = Date.now()) {
    let ts = syncedAtMs || 0;
    if (typeof updateTimeStr === 'string' && /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(updateTimeStr.trim())) {
      // smis.club 的 updateTime 为北京时间（UTC+8）
      const parsed = Date.parse(updateTimeStr.trim().replace(' ', 'T') + '+08:00');
      if (Number.isFinite(parsed)) ts = parsed;
    }
    if (!ts) return { text: '', stale: false };
    const diffMin = Math.max(0, Math.round((nowMs - ts) / 60000));
    if (diffMin < 1) return { text: '刚刚更新', stale: false };
    if (diffMin < 60) return { text: `${diffMin}分钟前`, stale: false };
    const diffHr = Math.round(diffMin / 60);
    if (diffHr < 24) return { text: `${diffHr}小时前`, stale: diffMin >= 60 };
    const diffDay = Math.round(diffHr / 24);
    return { text: `${diffDay}天前`, stale: true };
  }

  /* ========================= 3. 历史成交聚合与统计预估模型 ========================= */

  function buildDailySeries(rawPrices) {
    if (!Array.isArray(rawPrices) || rawPrices.length === 0) return [];
    const byDay = new Map();
    for (let i = 0; i < rawPrices.length; i++) {
      const pt = rawPrices[i];
      const t = Number(pt?.time);
      const px = Number(pt?.price_median);
      const vol = Math.max(1, Number.parseInt(pt?.purchases, 10) || 0);
      if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(px) || px <= 0) continue;
      const day = Math.floor(t / 86400);
      let bucket = byDay.get(day);
      if (!bucket) {
        bucket = { sumPV: 0, vol: 0, maxT: t };
        byDay.set(day, bucket);
      }
      bucket.sumPV += px * vol;
      bucket.vol += vol;
      if (t > bucket.maxT) bucket.maxT = t;
    }

    const days = Array.from(byDay.keys()).sort((a, b) => a - b);
    const series = days.map(day => {
      const b = byDay.get(day);
      return { day, price: b.sumPV / b.vol, vol: b.vol, maxT: b.maxT };
    });

    for (let i = 1; i < series.length - 1; i++) {
      const cur = series[i];
      if (cur.vol > 2) continue;
      const prev = series[i - 1].price;
      const next = series[i + 1].price;
      const neighborMid = (prev + next) / 2;
      if (neighborMid > 0 && (cur.price > neighborMid * 2.5 || cur.price < neighborMid * 0.4)) {
        cur.price = neighborMid;
      }
    }
    return series;
  }

  function computeRecentVwap(rawPrices, hours) {
    if (!Array.isArray(rawPrices) || rawPrices.length === 0) return null;
    let latestT = 0;
    for (let i = rawPrices.length - 1; i >= 0; i--) {
      const t = Number(rawPrices[i]?.time);
      if (Number.isFinite(t) && t > latestT) latestT = t;
    }
    if (!latestT) return null;
    const cutoff = latestT - hours * 3600;
    let sumPV = 0;
    let sumV = 0;
    for (let i = rawPrices.length - 1; i >= 0; i--) {
      const pt = rawPrices[i];
      const t = Number(pt?.time);
      const px = Number(pt?.price_median);
      const vol = Math.max(1, Number.parseInt(pt?.purchases, 10) || 0);
      if (!Number.isFinite(t) || t < cutoff) continue;
      if (!Number.isFinite(px) || px <= 0) continue;
      sumPV += px * vol;
      sumV += vol;
    }
    return sumV > 0 ? { vwap: sumPV / sumV, volume: sumV } : null;
  }

  function weightedQuantile(values, weights, q) {
    if (values.length === 0) return 0;
    const pairs = values.map((v, idx) => [v, weights[idx]]).sort((a, b) => a[0] - b[0]);
    let total = 0;
    for (let i = 0; i < pairs.length; i++) total += pairs[i][1];
    if (total <= 0) return pairs[Math.floor(pairs.length / 2)][0];
    const target = q * total;
    let cum = 0;
    for (let i = 0; i < pairs.length; i++) {
      const [v, w] = pairs[i];
      cum += w;
      if (cum >= target) {
        if (i === 0) return v;
        const [prevV] = pairs[i - 1];
        const prevCum = cum - w;
        const frac = w > 0 ? (target - prevCum) / w : 0;
        return prevV + frac * (v - prevV);
      }
    }
    return pairs[pairs.length - 1][0];
  }

  function weightedProbAtLeast(values, weights, threshold) {
    let total = 0;
    let hit = 0;
    for (let i = 0; i < values.length; i++) {
      const w = weights[i];
      total += w;
      if (values[i] >= threshold) hit += w;
    }
    return total > 0 ? hit / total : null;
  }

  function collectHorizonReturns(daily, H, lookbackDays, halfLifeDays) {
    if (daily.length < 3) return { rets: [], wts: [] };
    const latestDay = daily[daily.length - 1].day;
    const minStartDay = lookbackDays > 0 ? latestDay - lookbackDays - H : -Infinity;
    const byDay = new Map();
    for (let i = 0; i < daily.length; i++) byDay.set(daily[i].day, daily[i].price);

    const rets = [];
    const wts = [];
    const ln2 = Math.LN2;
    for (let i = 0; i < daily.length; i++) {
      const { day: d0, price: p0 } = daily[i];
      if (d0 < minStartDay || d0 + H > latestDay || p0 <= 0) continue;

      let targetDay = d0 + H;
      let pTarget = byDay.get(targetDay);
      let actualSpan = H;
      if (!pTarget) {
        if (byDay.has(targetDay - 1) && H > 1) {
          targetDay -= 1;
          pTarget = byDay.get(targetDay);
          actualSpan = H - 1;
        } else if (byDay.has(targetDay + 1) && targetDay + 1 <= latestDay) {
          targetDay += 1;
          pTarget = byDay.get(targetDay);
          actualSpan = H + 1;
        }
      }
      if (!pTarget || pTarget <= 0) continue;

      const rawLogRet = Math.log(pTarget / p0);
      const scaledRet = actualSpan === H ? rawLogRet : rawLogRet * (H / actualSpan);
      const age = Math.max(0, latestDay - targetDay);
      const weight = Math.exp((-ln2 * age) / halfLifeDays);
      rets.push(scaledRet);
      wts.push(weight);
    }
    return { rets, wts };
  }

  function estimateCooldownExit(params) {
    const {
      rawPrices = [],
      orderbook = null,
      bucketMinPriceMinor = null,
      cooldownDays = 7,
      customBuyMinor = null,
      exitMode = 'sell',
      publisherFeePct = DEFAULT_PUBLISHER_FEE,
      steamFeePct = DEFAULT_STEAM_FEE,
      currencyCfg = null,
      nowMs = Date.now(),
    } = params || {};

    const H = Math.max(1, Math.round(Number(cooldownDays) || 7));
    const step = getCurrencyStep(currencyCfg);
    const daily = buildDailySeries(rawPrices);
    const vwap24h = computeRecentVwap(rawPrices, 24);
    const vwap7d = computeRecentVwap(rawPrices, 24 * 7);
    const vwap30d = computeRecentVwap(rawPrices, 24 * 30);

    const minSellMinor =
      Number(orderbook?.amtMinSellOrder) > 0
        ? Math.round(Number(orderbook.amtMinSellOrder))
        : Number(bucketMinPriceMinor) > 0
          ? Math.round(Number(bucketMinPriceMinor))
          : vwap24h?.vwap > 0
            ? Math.round(vwap24h.vwap * 100)
            : daily.length > 0
              ? Math.round(daily[daily.length - 1].price * 100)
              : null;

    const maxBuyMinor = Number(orderbook?.amtMaxBuyOrder) > 0 ? Math.round(Number(orderbook.amtMaxBuyOrder)) : null;
    const quickBuyOrderMinor = maxBuyMinor ? maxBuyMinor + step.increment : null;

    const refRecentMajor = vwap7d?.vwap || vwap30d?.vwap || (daily.length > 0 ? daily[daily.length - 1].price : null);
    let anchorSellMinor = minSellMinor;
    let askDiverged = false;
    if (minSellMinor && refRecentMajor && refRecentMajor > 0) {
      const ratio = minSellMinor / 100 / refRecentMajor;
      if (ratio > 1.45 || ratio < 0.6) {
        askDiverged = true;
        anchorSellMinor = Math.max(step.floor, Math.round(refRecentMajor * 100));
      }
    }

    const spreadRatio =
      minSellMinor && maxBuyMinor && minSellMinor > 0 ? Math.max(0, (minSellMinor - maxBuyMinor) / minSellMinor) : null;
    const instantFactor =
      maxBuyMinor && anchorSellMinor && anchorSellMinor > 0 ? Math.min(1, maxBuyMinor / anchorSellMinor) : 1;

    const activeBuyMinor = customBuyMinor && customBuyMinor > 0 ? Math.round(customBuyMinor) : minSellMinor;
    const exitAnchorMinor =
      exitMode === 'instant' && maxBuyMinor
        ? Math.max(step.floor, Math.round((anchorSellMinor || minSellMinor || 0) * instantFactor))
        : anchorSellMinor;

    let avgDailyVol30d = 0;
    if (daily.length > 0) {
      const latestDay = daily[daily.length - 1].day;
      let sumVol = 0;
      for (let i = daily.length - 1; i >= 0; i--) {
        if (latestDay - daily[i].day < 30) sumVol += daily[i].vol;
        else break;
      }
      const span = Math.min(30, Math.max(1, latestDay - daily[0].day + 1));
      avgDailyVol30d = sumVol / span;
    }

    const baseLookback = Math.max(180, H * 10);
    const halfLife = Math.max(60, H * 4);
    let usedWindowDays = baseLookback;
    let dist = collectHorizonReturns(daily, H, baseLookback, halfLife);
    if (dist.rets.length < 15) {
      usedWindowDays = Math.max(365, baseLookback);
      dist = collectHorizonReturns(daily, H, usedWindowDays, Math.max(90, halfLife));
    }
    if (dist.rets.length < 15) {
      usedWindowDays = 0;
      dist = collectHorizonReturns(daily, H, 0, Math.max(120, halfLife));
    }

    const breakeven = activeBuyMinor ? calcBreakevenListing(activeBuyMinor, publisherFeePct, steamFeePct, step) : null;
    const breakevenGainPct =
      breakeven && activeBuyMinor > 0 ? (breakeven.buyerPays - activeBuyMinor) / activeBuyMinor : null;

    // 当前静态挂刀比例（按当前出手基准价扣税净到手计算：买价 / 净到手）
    const currentExitNet = exitAnchorMinor
      ? calcSteamSellerNet(exitAnchorMinor, publisherFeePct, steamFeePct, step).sellerNet
      : null;
    const staticRatio =
      activeBuyMinor > 0 && currentExitNet > 0 ? activeBuyMinor / currentExitNet : null;

    const unlockDate = new Date(nowMs + H * 86400 * 1000);
    const baseSummary = {
      cooldownDays: H,
      unlockDate,
      exitMode,
      minSellMinor,
      maxBuyMinor,
      quickBuyOrderMinor,
      anchorSellMinor,
      exitAnchorMinor,
      activeBuyMinor,
      askDiverged,
      spreadRatio,
      instantFactor,
      staticRatio,
      vwap24hMinor: vwap24h?.vwap ? Math.round(vwap24h.vwap * 100) : null,
      vwap7dMinor: vwap7d?.vwap ? Math.round(vwap7d.vwap * 100) : null,
      vwap30dMinor: vwap30d?.vwap ? Math.round(vwap30d.vwap * 100) : null,
      avgDailyVol30d,
      sampleCount: dist.rets.length,
      usedWindowDays,
      publisherFeePct,
      steamFeePct,
      breakeven,
      breakevenGainPct,
      insufficient: dist.rets.length < 8 || !exitAnchorMinor,
    };

    if (baseSummary.insufficient) {
      return { ...baseSummary, scenarios: null, breakevenProb: null };
    }

    const q10 = weightedQuantile(dist.rets, dist.wts, 0.10);
    const q25 = weightedQuantile(dist.rets, dist.wts, 0.25);
    const q50 = weightedQuantile(dist.rets, dist.wts, 0.50);
    const q75 = weightedQuantile(dist.rets, dist.wts, 0.75);
    const q90 = weightedQuantile(dist.rets, dist.wts, 0.90);

    const buildScenario = (key, label, logRet) => {
      const rawMinor = Math.max(step.floor, Math.round(exitAnchorMinor * Math.exp(logRet)));
      const listMinor = clampStep(rawMinor, step.floor, step.increment, false);
      const feeInfo = calcSteamSellerNet(listMinor, publisherFeePct, steamFeePct, step);
      const netMinor = feeInfo.sellerNet;
      const profitMinor = activeBuyMinor ? netMinor - activeBuyMinor : null;
      const profitPct = activeBuyMinor > 0 ? profitMinor / activeBuyMinor : null;
      const discountRatio = activeBuyMinor > 0 && netMinor > 0 ? activeBuyMinor / netMinor : null;
      const vsCurrentPct = anchorSellMinor > 0 ? (listMinor - anchorSellMinor) / anchorSellMinor : null;
      return {
        key,
        label,
        logRet,
        returnPct: Math.exp(logRet) - 1,
        listMinor,
        netMinor,
        steamFee: feeInfo.steamFee,
        publisherFee: feeInfo.publisherFee,
        profitMinor,
        profitPct,
        discountRatio,
        vsCurrentPct,
      };
    };

    const scenarios = {
      p10: buildScenario('p10', '极端悲观', q10),
      p25: buildScenario('p25', '保守 (P25)', q25),
      p50: buildScenario('p50', '中性预估 (P50)', q50),
      p75: buildScenario('p75', '乐观 (P75)', q75),
      p90: buildScenario('p90', '极端乐观', q90),
    };

    let breakevenProb = null;
    if (breakeven && breakeven.buyerPays > 0 && exitAnchorMinor > 0) {
      const reqLogRet = Math.log(breakeven.buyerPays / exitAnchorMinor);
      breakevenProb = weightedProbAtLeast(dist.rets, dist.wts, reqLogRet);
    }

    return {
      ...baseSummary,
      scenarios,
      breakevenProb,
    };
  }

  /* ========================= 4. Steam SSR 解析（纯函数供单测复用） ========================= */

  function parseSsrPayload(ssrObj) {
    const out = {
      appid: null,
      itemNameSlug: null,
      currencyCfg: null,
      bCommodity: false,
      buckets: [],
      initialSelectedBucketID: null,
      initialFallbackBucketID: null,
      publisherFeePct: null,
      priceHistories: new Map(),
      orderbooks: new Map(),
      descriptions: new Map(),
    };
    if (!ssrObj) return out;

    const loaderData = Array.isArray(ssrObj.loaderData) ? ssrObj.loaderData : [];
    for (let i = 0; i < loaderData.length; i++) {
      let item = loaderData[i];
      if (typeof item === 'string') {
        try {
          item = JSON.parse(item);
        } catch {
          continue;
        }
      }
      if (!item || typeof item !== 'object') continue;
      if (item.filterConfig?.currency) {
        out.currencyCfg = item.filterConfig.currency;
      }
      if (Array.isArray(item.buckets)) {
        out.appid = Number(item.appid) || out.appid;
        out.buckets = item.buckets;
        out.bCommodity = Boolean(item.bCommodity);
        out.initialSelectedBucketID = item.initialSelectedBucketID || null;
        out.initialFallbackBucketID = item.initialFallbackBucketID || null;
        out.itemNameSlug = item.listingQuery?.strItemName || null;
      }
    }

    let qd = ssrObj.renderContext?.queryData;
    if (typeof qd === 'string') {
      try {
        qd = JSON.parse(qd);
      } catch {
        qd = null;
      }
    }
    const queries = Array.isArray(qd?.queries) ? qd.queries : [];
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      const qk = q?.queryKey;
      const qdata = q?.state?.data;
      if (!Array.isArray(qk) || !qdata) continue;

      if (qk[0] === 'market' && qk[1] === 'pricehistory' && qk[3] && Array.isArray(qdata.prices)) {
        out.appid = out.appid || Number(qk[2]) || null;
        out.priceHistories.set(String(qk[3]), qdata);
      } else if (qk[0] === 'market' && qk[1] === 'orderbook' && qk[3]) {
        out.appid = out.appid || Number(qk[2]) || null;
        out.orderbooks.set(String(qk[3]), qdata);
      } else if (qk[0] === 'market' && qk[1] === 'description' && qk[3] && typeof qk[3] === 'string') {
        out.descriptions.set(String(qk[3]), qdata);
      } else if (qk[0] === 'market_item_search' && Array.isArray(qdata.pages)) {
        const firstListing = qdata.pages[0]?.listings?.[0];
        if (firstListing && Number.isFinite(Number(firstListing.publisherFeePct))) {
          out.publisherFeePct = Math.round(Number(firstListing.publisherFeePct) * 1000) / 1000;
        }
      }
    }
    return out;
  }

  function resolveBucketCooldownDays(description, appid) {
    const mRes = Number(description?.market_marketable_restriction);
    if (Number.isFinite(mRes) && mRes > 0) return Math.round(mRes);
    const tRes = Number(description?.market_tradable_restriction);
    if (Number.isFinite(tRes) && tRes > 0) return Math.round(tRes);
    return Number(appid) === 730 ? 7 : 7;
  }

  function parseRouteFromPath(pathname) {
    const m = /^\/market\/listings\/(\d+)\/([^/?#]+)(?:\/([^/?#]+))?/.exec(pathname || '');
    if (!m) return null;
    const decode = s => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    return {
      appid: Number(m[1]),
      itemSlug: decode(m[2]),
      bucketParam: m[3] ? decode(m[3]) : null,
    };
  }

  if (IS_NODE_TEST) {
    module.exports = {
      calcSteamBuyerPrice,
      calcSteamSellerNet,
      calcBreakevenListing,
      isCnyCurrency,
      resolveSteamCurrencyCode,
      formatMoneyMinor,
      formatCnyMajor,
      formatCnyFromWalletMinor,
      formatSignedCnyFromWalletMinor,
      formatSignedMoneyMinor,
      formatPct,
      formatDiscountRatio,
      parseUserPriceToMinor,
      normalizeSmisItem,
      extractSmisItemsFromPayload,
      normalizeCsqaqItem,
      extractCsqaqItemsFromPayload,
      mergeSmisCache,
      findSmisRecord,
      getSortedSmisPlatforms,
      resolveFxCnyPerWallet,
      convertCnyToWalletMinor,
      formatRelativeAge,
      buildDailySeries,
      computeRecentVwap,
      weightedQuantile,
      estimateCooldownExit,
      parseSsrPayload,
      resolveBucketCooldownDays,
      parseRouteFromPath,
    };
    return;
  }

  /* ========================= 5. 站点路由分发 ========================= */

  function readSmisCache() {
    try {
      if (typeof GM_getValue === 'function') {
        const c = GM_getValue(SMIS_CACHE_KEY, null);
        if (c && typeof c === 'object' && c.items && typeof c.items === 'object') return c;
      }
    } catch {
      /* 忽略 */
    }
    return { version: 1, updatedAt: 0, items: {} };
  }

  function writeSmisCache(cache) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(SMIS_CACHE_KEY, cache);
    } catch {
      /* 忽略 */
    }
  }

  function readFxCache() {
    try {
      if (typeof GM_getValue === 'function') {
        const c = GM_getValue(FX_CACHE_KEY, null);
        if (c && typeof c === 'object' && c.rates && typeof c.rates === 'object') return c;
      }
    } catch {
      /* 忽略 */
    }
    return null;
  }

  function writeFxCache(cache) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(FX_CACHE_KEY, cache);
    } catch {
      /* 忽略 */
    }
  }

  const HOST = PAGE_WIN.location.hostname;
  if (HOST === 'smis.club' || HOST.endsWith('.smis.club')) {
    runExternalSiteSide({
      siteName: 'smis.club',
      urlMarker: '/api/commodity/',
      extractor: extractSmisItemsFromPayload,
      searchSelectors: ['input[placeholder="请输入饰品名称搜索"]', '#layout-input'],
    });
    return;
  }
  if (HOST === 'csqaq.com' || HOST.endsWith('.csqaq.com')) {
    runExternalSiteSide({
      siteName: 'csqaq.com',
      urlMarker: '/proxies/api/v1/info/',
      extractor: extractCsqaqItemsFromPayload,
      searchSelectors: ['.ant-select-selection-search-input', 'input[placeholder*="搜索"]'],
    });
    return;
  }
  if (HOST === 'steamcommunity.com') {
    runSteamSide();
    return;
  }
  return;

  /* ========================= 6. 挂刀行情站侧（smis.club / csqaq.com）：无感同步挂刀价 ========================= */

  function runExternalSiteSide({ siteName, urlMarker, extractor, searchSelectors }) {
    let pendingItems = [];
    let flushTimer = null;
    let badgeEl = null;
    let badgeFadeTimer = null;
    let badgeDismissed = false;

    function showSyncBadge(batchCount, totalCount) {
      if (badgeDismissed || !document.body) return;
      if (!badgeEl) {
        badgeEl = document.createElement('div');
        badgeEl.id = 'smce-smis-badge';
        Object.assign(badgeEl.style, {
          position: 'fixed',
          right: '14px',
          bottom: '14px',
          zIndex: '9999',
          background: 'rgba(20, 26, 33, 0.92)',
          color: '#c5ccd4',
          border: '1px solid rgba(102, 192, 244, 0.35)',
          borderRadius: '4px',
          padding: '5px 10px',
          fontSize: '11.5px',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif',
          cursor: 'pointer',
          transition: 'opacity 0.3s ease',
          userSelect: 'none',
          boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
        });
        badgeEl.title = `已从 ${siteName} 同步至 Steam 市场冷却预估插件（点击隐藏）`;
        badgeEl.addEventListener('click', () => {
          badgeDismissed = true;
          badgeEl?.remove();
        });
        document.body.appendChild(badgeEl);
      }
      badgeEl.textContent = `挂刀价已同步 +${batchCount} 件（共 ${totalCount} 件）`;
      badgeEl.style.opacity = '1';
      if (badgeFadeTimer) clearTimeout(badgeFadeTimer);
      badgeFadeTimer = setTimeout(() => {
        if (badgeEl) badgeEl.style.opacity = '0.45';
      }, 4000);
    }

    function flushPending() {
      flushTimer = null;
      if (!pendingItems.length) return;
      const batch = pendingItems.splice(0, pendingItems.length);
      const { cache, count, total } = mergeSmisCache(readSmisCache(), batch, SMIS_MAX_CACHE);
      if (count > 0) {
        writeSmisCache(cache);
        showSyncBadge(count, total);
      }
    }

    function handleSiteResponse(urlStr, json) {
      if (!urlStr || !json) return;
      let path = '';
      try {
        path = new URL(urlStr, PAGE_WIN.location.origin).pathname;
      } catch {
        return;
      }
      const items = extractor(path, json);
      if (!items.length) return;
      pendingItems.push(...items);
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(flushPending, 200);
    }

    // 兼容 XHR（axios）与 fetch，纯只读旁路读取站点自己已拿到的响应
    const XHR = PAGE_WIN.XMLHttpRequest;
    if (XHR && XHR.prototype && !XHR.prototype.__smceSiteHooked) {
      XHR.prototype.__smceSiteHooked = true;
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url, ...rest) {
        this.__smceUrl = typeof url === 'string' ? url : '';
        return origOpen.call(this, method, url, ...rest);
      };
      XHR.prototype.send = function (...args) {
        if (this.__smceUrl && this.__smceUrl.includes(urlMarker)) {
          this.addEventListener('load', () => {
            try {
              if (this.status === 200 && this.responseText) {
                handleSiteResponse(this.__smceUrl, JSON.parse(this.responseText));
              }
            } catch {
              /* 忽略 */
            }
          });
        }
        return origSend.apply(this, args);
      };
    }

    if (PAGE_WIN.fetch && !PAGE_WIN.__smceSiteFetchHooked) {
      PAGE_WIN.__smceSiteFetchHooked = true;
      const origFetch = PAGE_WIN.fetch.bind(PAGE_WIN);
      PAGE_WIN.fetch = function (input, init) {
        const urlStr = typeof input === 'string' ? input : input?.url || '';
        const p = origFetch(input, init);
        if (urlStr && urlStr.includes(urlMarker)) {
          p.then(resp => {
            if (!resp || !resp.ok) return;
            resp
              .clone()
              .json()
              .then(json => handleSiteResponse(urlStr, json))
              .catch(() => {});
          }).catch(() => {});
        }
        return p;
      };
    }

    // 支持从 Steam 面板点查价跳过来时自动填词搜索（#smce_q=...）
    function tryAutoSearchFromHash() {
      const hash = PAGE_WIN.location.hash || '';
      const m = /^#smce_q=(.+)$/.exec(hash);
      if (!m) return;
      let keyword = '';
      try {
        keyword = decodeURIComponent(m[1]).trim();
      } catch {
        return;
      }
      if (!keyword) return;

      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        let input = null;
        for (const sel of searchSelectors) {
          input = document.querySelector(sel);
          if (input) break;
        }
        if (input) {
          clearInterval(timer);
          try {
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(PAGE_WIN.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(input, keyword);
            else input.value = keyword;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            setTimeout(() => {
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
            }, 200);
            PAGE_WIN.history.replaceState(null, '', PAGE_WIN.location.pathname + PAGE_WIN.location.search);
          } catch {
            /* 忽略 */
          }
        } else if (tries >= 40) {
          clearInterval(timer);
        }
      }, 250);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryAutoSearchFromHash, { once: true });
    } else {
      tryAutoSearchFromHash();
    }
  }

  /* ========================= 7. Steam 市场侧：面板渲染与实时联动 ========================= */

  function runSteamSide() {
    if (typeof PAGE_WIN.__smceTeardown === 'function') {
      try {
        PAGE_WIN.__smceTeardown();
      } catch {
        /* 忽略 */
      }
    }

    function loadPrefs() {
      const fallback = { collapsed: false, exitMode: 'sell', displayCurrency: 'cny' };
      try {
        if (typeof GM_getValue === 'function') {
          const saved = GM_getValue(STORAGE_KEY, null);
          if (saved && typeof saved === 'object') return { ...fallback, ...saved };
        }
      } catch {
        /* 忽略 */
      }
      return fallback;
    }

    function savePrefs(patch) {
      Object.assign(prefs, patch);
      try {
        if (typeof GM_setValue === 'function') GM_setValue(STORAGE_KEY, prefs);
      } catch {
        /* 忽略 */
      }
    }

    const prefs = loadPrefs();
    const state = {
      routeKey: '',
      appid: null,
      currencyCfg: null,
      publisherFeePct: DEFAULT_PUBLISHER_FEE,
      buckets: [],
      activeBucketId: null,
      manualBucketOverride: null,
      lastSeenHistBucket: null,
      lastSeenDomBucket: null,
      cooldownDays: 7,
      userTouchedCooldown: false,
      exitMode: prefs.exitMode === 'instant' ? 'instant' : 'sell',
      displayCurrency: prefs.displayCurrency === 'native' ? 'native' : 'cny',
      collapsed: Boolean(prefs.collapsed),
      customBuyMinor: null,
      manualBuyCny: null,
      // 'auto' | 'direct' | 'buyorder' | 'manual' | 'smis:<platKey>'
      buySource: 'auto',
      smisCache: readSmisCache(),
      fxCache: readFxCache(),
      fxFetching: false,
      priceHistories: new Map(),
      orderbooks: new Map(),
      descriptions: new Map(),
      inFlight: new Set(),
      loadingBucket: false,
      ssrHydrated: false,
    };

    let uiRefs = null;
    let renderTimer = null;
    let mountObserver = null;
    let pollTimer = null;
    let pageLoadedAt = 0;
    const origFetch = PAGE_WIN.fetch ? PAGE_WIN.fetch.bind(PAGE_WIN) : null;

    function ensureFxRatesLoaded() {
      if (isCnyCurrency(state.currencyCfg)) return;
      if (state.fxCache?.fetchedAt && Date.now() - state.fxCache.fetchedAt < FX_TTL_MS) return;
      if (state.fxFetching) return;
      state.fxFetching = true;

      const onSuccess = json => {
        if (json && json.result === 'success' && json.rates && typeof json.rates === 'object') {
          const fresh = {
            fetchedAt: Date.now(),
            updatedUtc: json.time_last_update_utc || null,
            rates: json.rates,
          };
          state.fxCache = fresh;
          writeFxCache(fresh);
          scheduleRender(10);
        }
      };

      if (typeof GM_xmlhttpRequest === 'function') {
        try {
          GM_xmlhttpRequest({
            method: 'GET',
            url: FX_API_URL,
            timeout: 10000,
            onload: resp => {
              state.fxFetching = false;
              try {
                if (resp.status === 200 && resp.responseText) onSuccess(JSON.parse(resp.responseText));
              } catch {
                /* 忽略 */
              }
            },
            onerror: () => {
              state.fxFetching = false;
            },
            ontimeout: () => {
              state.fxFetching = false;
            },
          });
          return;
        } catch {
          /* 降级到 fetch */
        }
      }

      if (origFetch) {
        origFetch(FX_API_URL)
          .then(r => (r.ok ? r.json() : null))
          .then(onSuccess)
          .catch(() => {})
          .finally(() => {
            state.fxFetching = false;
          });
      } else {
        state.fxFetching = false;
      }
    }

    function markPageLoaded() {
      if (!pageLoadedAt) pageLoadedAt = Date.now();
    }

    function scheduleRender(delay = 30) {
      if (renderTimer) clearTimeout(renderTimer);
      renderTimer = setTimeout(() => {
        renderTimer = null;
        syncActiveBucketFromContext();
        if (ensureMounted()) renderPanel();
      }, delay);
    }

    function ingestQueryActionResponse(urlStr, payload) {
      if (!payload || typeof payload !== 'object') return;
      let url;
      try {
        url = new URL(urlStr, PAGE_WIN.location.href);
      } catch {
        return;
      }
      const q = url.searchParams.get('q');
      const qpRaw = url.searchParams.get('qp');
      if (!q || !qpRaw) return;
      let qp;
      try {
        qp = JSON.parse(qpRaw);
      } catch {
        return;
      }
      if (!Array.isArray(qp)) return;

      if (url.pathname === '/market/orderbook' && q === 'Load' && qp.length >= 2) {
        const bucketId = String(qp[1]);
        const bookData = payload?.data?.data || payload?.data;
        if (bookData && (bookData.amtMinSellOrder != null || bookData.amtMaxBuyOrder != null)) {
          state.orderbooks.set(bucketId, bookData);
          if (!state.manualBucketOverride && state.buckets.some(b => b.bucket_id === bucketId) && bucketId !== state.activeBucketId) {
            switchBucket(bucketId, false);
          } else if (bucketId === state.activeBucketId) {
            scheduleRender(20);
          }
        }
      } else if (url.pathname === '/market/actions' && q === 'QueryPriceHistory' && qp.length >= 2) {
        const bucketId = String(qp[1]);
        const ph = payload?.data;
        if (ph && Array.isArray(ph.prices)) {
          state.priceHistories.set(bucketId, ph);
          if (bucketId === state.activeBucketId) scheduleRender(20);
        }
      } else if (url.pathname === '/market/actions' && q === 'QueryDescription' && qp.length >= 2) {
        const bucketId = String(qp[1]);
        const desc = payload?.data;
        if (desc && typeof desc === 'object') {
          state.descriptions.set(bucketId, desc);
          if (bucketId === state.activeBucketId) scheduleRender(20);
        }
      } else if (url.pathname === '/market/actions' && q === 'QueryListingsForItem') {
        const first = payload?.data?.listings?.[0];
        if (first && Number.isFinite(Number(first.publisherFeePct))) {
          state.publisherFeePct = Math.round(Number(first.publisherFeePct) * 1000) / 1000;
        }
      }
    }

    function installNetworkAndHistoryHooks() {
      if (origFetch && !PAGE_WIN.__smceFetchHooked) {
        PAGE_WIN.__smceFetchHooked = true;
        PAGE_WIN.fetch = function smceWrappedFetch(input, init) {
          const urlStr = typeof input === 'string' ? input : input?.url || '';
          const promise = origFetch(input, init);
          if (urlStr && (urlStr.includes('/market/orderbook') || urlStr.includes('/market/actions'))) {
            promise
              .then(resp => {
                if (!resp || !resp.ok) return;
                resp
                  .clone()
                  .json()
                  .then(json => ingestQueryActionResponse(urlStr, json))
                  .catch(() => {});
              })
              .catch(() => {});
          }
          return promise;
        };
      }

      const wrapHistory = method => {
        const orig = PAGE_WIN.history?.[method];
        if (typeof orig !== 'function' || orig.__smceWrapped) return;
        const wrapped = function (...args) {
          const res = orig.apply(this, args);
          onLocationOrHistoryChange();
          return res;
        };
        wrapped.__smceWrapped = true;
        PAGE_WIN.history[method] = wrapped;
      };
      wrapHistory('pushState');
      wrapHistory('replaceState');
      PAGE_WIN.addEventListener('popstate', onLocationOrHistoryChange);
    }

    function onLocationOrHistoryChange() {
      const route = parseRouteFromPath(PAGE_WIN.location.pathname);
      if (!route) return;
      const newRouteKey = `${route.appid}:${route.itemSlug}`;
      if (newRouteKey !== state.routeKey) {
        state.routeKey = newRouteKey;
        state.appid = route.appid;
        state.buckets = [];
        state.activeBucketId = null;
        state.manualBucketOverride = null;
        state.lastSeenHistBucket = null;
        state.lastSeenDomBucket = null;
        state.customBuyMinor = null;
        state.manualBuyCny = null;
        state.buySource = 'auto';
        state.userTouchedCooldown = false;
        state.ssrHydrated = false;
        hydrateFromSsr();
      } else {
        const histName = PAGE_WIN.history?.state?.marketQuery?.strItemName;
        if (histName && state.buckets.some(b => b.bucket_id === histName)) {
          state.lastSeenHistBucket = histName;
          state.manualBucketOverride = null;
          if (histName !== state.activeBucketId) switchBucket(histName, false);
        } else if (route.bucketParam && state.buckets.some(b => b.bucket_id === route.bucketParam)) {
          state.lastSeenHistBucket = route.bucketParam;
          state.manualBucketOverride = null;
          if (route.bucketParam !== state.activeBucketId) switchBucket(route.bucketParam, false);
        }
      }
      scheduleRender(60);
    }

    async function fetchSteamQueryAction(path, q, qp) {
      if (!origFetch) return null;
      const url = new URL(path, PAGE_WIN.location.origin);
      url.searchParams.set('q', q);
      url.searchParams.set('qp', JSON.stringify(qp));
      const resp = await origFetch(url.toString(), {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          [ACTION_HEADER]: 'queryAction',
          Accept: 'application/json',
        },
      });
      if (!resp.ok) return null;
      const json = await resp.json();
      return json?.data ?? null;
    }

    async function ensureBucketData(appid, bucketId) {
      if (!appid || !bucketId) return;
      const tasks = [];
      if (!state.priceHistories.has(bucketId)) {
        const k = `ph:${appid}:${bucketId}`;
        if (!state.inFlight.has(k)) {
          state.inFlight.add(k);
          tasks.push(
            fetchSteamQueryAction('/market/actions', 'QueryPriceHistory', [appid, bucketId])
              .then(data => {
                if (data && Array.isArray(data.prices)) state.priceHistories.set(bucketId, data);
              })
              .catch(() => {})
              .finally(() => state.inFlight.delete(k)),
          );
        }
      }
      if (!state.orderbooks.has(bucketId)) {
        const k = `ob:${appid}:${bucketId}`;
        if (!state.inFlight.has(k)) {
          state.inFlight.add(k);
          tasks.push(
            fetchSteamQueryAction('/market/orderbook', 'Load', [appid, bucketId])
              .then(data => {
                const ob = data?.data || data;
                if (ob && (ob.amtMinSellOrder != null || ob.amtMaxBuyOrder != null)) {
                  state.orderbooks.set(bucketId, ob);
                }
              })
              .catch(() => {})
              .finally(() => state.inFlight.delete(k)),
          );
        }
      }
      if (tasks.length > 0) {
        state.loadingBucket = true;
        scheduleRender(0);
        await Promise.all(tasks);
        state.loadingBucket = false;
        scheduleRender(10);
      }
    }

    function switchBucket(bucketId, isManual = false) {
      if (!bucketId) return;
      const changed = state.activeBucketId !== bucketId;
      state.activeBucketId = bucketId;
      if (isManual) state.manualBucketOverride = bucketId;
      if (changed) {
        state.customBuyMinor = null;
        state.manualBuyCny = null;
        state.buySource = 'auto';
        if (!state.userTouchedCooldown) {
          const desc = state.descriptions.get(bucketId);
          state.cooldownDays = resolveBucketCooldownDays(desc, state.appid);
        }
        ensureBucketData(state.appid, bucketId);
        scheduleRender(10);
      }
    }

    function detectSelectedBucketFromDom() {
      if (!state.buckets || state.buckets.length <= 1) return null;
      const selectedTabs = document.querySelectorAll('[data-selected="true"]');
      if (!selectedTabs.length) return null;
      const switches = Array.from(document.querySelectorAll('[role="switch"]'));
      let stOn = false;
      let suvOn = false;
      for (const sw of switches) {
        const checked = sw.getAttribute('aria-checked') === 'true' || sw.dataset.state === 'checked';
        if (!checked) continue;
        const parentText = (sw.parentElement?.textContent || '').trim();
        if (/StatTrak/i.test(parentText)) stOn = true;
        if (/纪念品|Souvenir/i.test(parentText)) suvOn = true;
      }

      for (const el of selectedTabs) {
        const txt = (el.textContent || '').trim();
        if (!txt || txt.length > 80) continue;
        if (/^(周|月|年|总览|Week|Month|Year|Lifetime)$/i.test(txt)) continue;
        const candidates = state.buckets.filter(b => {
          const inside = (b.localized_name_inside_group || '').trim();
          return inside && txt.includes(inside.replace(/^(StatTrak™|纪念品|Souvenir)\s*/i, ''));
        });
        if (candidates.length === 1) return candidates[0].bucket_id;
        if (candidates.length > 1) {
          const exact = candidates.find(b => {
            const isSt = /StatTrak/i.test(b.bucket_id);
            const isSuv = /^Souvenir\b/i.test(b.bucket_id);
            return isSt === stOn && isSuv === suvOn;
          });
          if (exact) return exact.bucket_id;
        }
      }
      return null;
    }

    function syncActiveBucketFromContext() {
      if (!state.buckets.length) return;
      const histName = PAGE_WIN.history?.state?.marketQuery?.strItemName;
      if (histName && state.buckets.some(b => b.bucket_id === histName)) {
        if (histName !== state.lastSeenHistBucket) {
          state.lastSeenHistBucket = histName;
          state.manualBucketOverride = null;
          if (histName !== state.activeBucketId) switchBucket(histName, false);
        }
        return;
      }
      const domBucket = detectSelectedBucketFromDom();
      if (domBucket && domBucket !== state.lastSeenDomBucket) {
        state.lastSeenDomBucket = domBucket;
        state.manualBucketOverride = null;
        if (domBucket !== state.activeBucketId) switchBucket(domBucket, false);
      }
    }

    async function fetchFreshSsrFromHtml(href) {
      if (!origFetch) return;
      const key = `html:${href}`;
      if (state.inFlight.has(key)) return;
      state.inFlight.add(key);
      state.loadingBucket = true;
      scheduleRender(0);
      try {
        const resp = await origFetch(href, { credentials: 'same-origin' });
        if (!resp.ok) return;
        const html = await resp.text();
        const match = /<script[^>]+id="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
        if (!match) return;
        const freshSsr = JSON.parse(match[1]);
        applyParsedSsr(parseSsrPayload(freshSsr), parseRouteFromPath(PAGE_WIN.location.pathname));
      } catch {
        /* 忽略 */
      } finally {
        state.inFlight.delete(key);
        state.loadingBucket = false;
        scheduleRender(20);
      }
    }

    function applyParsedSsr(parsed, route) {
      if (parsed.appid) state.appid = parsed.appid;
      if (parsed.currencyCfg) state.currencyCfg = parsed.currencyCfg;
      if (parsed.publisherFeePct != null) state.publisherFeePct = parsed.publisherFeePct;
      if (parsed.buckets.length > 0) state.buckets = parsed.buckets;

      parsed.priceHistories.forEach((v, k) => state.priceHistories.set(k, v));
      parsed.orderbooks.forEach((v, k) => state.orderbooks.set(k, v));
      parsed.descriptions.forEach((v, k) => state.descriptions.set(k, v));

      const histName = PAGE_WIN.history?.state?.marketQuery?.strItemName;
      const initialBucket =
        (histName && state.buckets.some(b => b.bucket_id === histName) && histName) ||
        (route?.bucketParam && state.buckets.some(b => b.bucket_id === route.bucketParam) && route.bucketParam) ||
        parsed.initialSelectedBucketID ||
        parsed.initialFallbackBucketID ||
        state.buckets[0]?.bucket_id ||
        Array.from(state.priceHistories.keys())[0] ||
        null;

      if (histName && state.buckets.some(b => b.bucket_id === histName)) {
        state.lastSeenHistBucket = histName;
      }

      if (initialBucket) {
        state.activeBucketId = initialBucket;
        const desc = state.descriptions.get(initialBucket);
        if (!state.userTouchedCooldown) {
          state.cooldownDays = resolveBucketCooldownDays(desc, state.appid);
        }
        ensureBucketData(state.appid, initialBucket);
      }
      state.ssrHydrated = true;
      return Boolean(initialBucket);
    }

    function hydrateFromSsr() {
      let ssrObj = PAGE_WIN.SSR;
      if (!ssrObj) {
        const el = document.getElementById('valve-ssr-data');
        if (el?.textContent) {
          try {
            ssrObj = JSON.parse(el.textContent);
          } catch {
            ssrObj = null;
          }
        }
      }
      const route = parseRouteFromPath(PAGE_WIN.location.pathname);
      if (route) {
        state.routeKey = `${route.appid}:${route.itemSlug}`;
        state.appid = route.appid;
      }
      if (!ssrObj) return false;

      const parsed = parseSsrPayload(ssrObj);
      if (route && parsed.itemNameSlug && parsed.itemNameSlug !== route.itemSlug) {
        fetchFreshSsrFromHtml(PAGE_WIN.location.href);
        return false;
      }
      return applyParsedSsr(parsed, route);
    }

    /* ------------------------- Shadow DOM 紧凑面板 ------------------------- */

    const PANEL_CSS = `
      :host {
        display: block;
        width: 100%;
        box-sizing: border-box;
        margin: 0 0 12px 0;
        font-family: var(--font-family, "Motiva Sans", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif);
        color: var(--color-text-body-body, #c5ccd4);
        font-size: 12px;
        line-height: 1.4;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      .card {
        background: #141a21;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 4px;
        overflow: hidden;
      }
      .topbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 12px;
        background: #182029;
        border-bottom: 1px solid rgba(255, 255, 255, 0.07);
        flex-wrap: wrap;
      }
      .card.collapsed .topbar {
        border-bottom: none;
      }
      .title-group {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .title {
        font-size: 12.5px;
        font-weight: 600;
        color: var(--color-text-body-title, #e9edf2);
        white-space: nowrap;
      }
      .item-tag {
        font-size: 11.5px;
        color: #8b929a;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 240px;
      }
      .bucket-select {
        background: #10161c;
        color: #d7dfe8;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 3px;
        padding: 2px 6px;
        font-size: 11.5px;
        max-width: 210px;
        outline: none;
        cursor: pointer;
      }
      .bucket-select:focus {
        border-color: #66c0f4;
      }
      .collapsed-summary {
        display: none;
        font-size: 12px;
        color: #c5ccd4;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .card.collapsed .collapsed-summary {
        display: inline-block;
      }
      .controls {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .seg {
        display: inline-flex;
        background: #0e141b;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 3px;
        padding: 2px;
        gap: 1px;
      }
      .seg button {
        appearance: none;
        border: none;
        background: transparent;
        color: #8b929a;
        font-size: 11px;
        padding: 2px 7px;
        border-radius: 2px;
        cursor: pointer;
        font-family: inherit;
        line-height: 1.3;
        white-space: nowrap;
      }
      .seg button:hover {
        color: #e9edf2;
      }
      .seg button[data-active="true"] {
        background: #273444;
        color: #66c0f4;
        font-weight: 600;
      }
      .collapse-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: #0e141b;
        color: #8b929a;
        border-radius: 3px;
        width: 22px;
        height: 22px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        font-size: 11px;
        padding: 0;
      }
      .collapse-btn:hover {
        color: #e9edf2;
        border-color: rgba(255, 255, 255, 0.18);
      }
      .body {
        display: block;
      }
      .card.collapsed .body {
        display: none;
      }
      .smis-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 12px;
        background: rgba(130, 180, 97, 0.05);
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        flex-wrap: wrap;
      }
      .smis-row.hidden {
        display: none;
      }
      .smis-left {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .smis-right {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 11px;
        color: #7c858f;
        white-space: nowrap;
      }
      .smis-age.stale {
        color: #dcb259;
      }
      .ext-link {
        color: #66c0f4;
        text-decoration: none;
        font-size: 11px;
        white-space: nowrap;
      }
      .ext-link:hover {
        text-decoration: underline;
      }
      .plat-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.11);
        background: #18222d;
        color: #c5ccd4;
        border-radius: 3px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
        font-family: inherit;
        font-variant-numeric: tabular-nums;
        height: 22px;
        white-space: nowrap;
      }
      .plat-btn:hover {
        border-color: rgba(130, 180, 97, 0.55);
        color: #e9edf2;
      }
      .plat-btn[data-active="true"] {
        border-color: rgba(130, 180, 97, 0.75);
        background: rgba(130, 180, 97, 0.16);
        color: #9dd17a;
        font-weight: 600;
      }
      .input-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        flex-wrap: wrap;
      }
      .buy-group {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .field-label {
        color: #8b929a;
        font-size: 11.5px;
        white-space: nowrap;
      }
      .price-input-wrap {
        display: inline-flex;
        align-items: center;
        background: #0d1218;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 3px;
        padding: 0 6px;
        height: 24px;
      }
      .price-input-wrap:focus-within {
        border-color: #66c0f4;
      }
      .cur-sym {
        color: #8b929a;
        font-size: 11.5px;
        margin-right: 3px;
        user-select: none;
      }
      .price-input {
        width: 84px;
        border: none;
        background: transparent;
        color: #e9edf2;
        font-size: 12.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        font-family: inherit;
        outline: none;
        padding: 0;
      }
      .quick-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: #1b242f;
        color: #b8c2cc;
        border-radius: 3px;
        padding: 2px 7px;
        font-size: 11px;
        cursor: pointer;
        font-family: inherit;
        font-variant-numeric: tabular-nums;
        height: 24px;
        white-space: nowrap;
        text-decoration: none;
        display: inline-flex;
        align-items: center;
      }
      .quick-btn:hover {
        border-color: rgba(102, 192, 244, 0.45);
        color: #e9edf2;
      }
      .quick-btn[data-active="true"] {
        border-color: rgba(102, 192, 244, 0.65);
        background: rgba(102, 192, 244, 0.14);
        color: #66c0f4;
      }
      .quick-btn.smis-lookup {
        border-color: rgba(130, 180, 97, 0.35);
        color: #9dd17a;
      }
      .quick-btn.smis-lookup:hover {
        border-color: rgba(130, 180, 97, 0.7);
        background: rgba(130, 180, 97, 0.12);
      }
      .quick-btn.hidden {
        display: none;
      }
      .breakeven-group {
        display: flex;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
        font-variant-numeric: tabular-nums;
      }
      .metric-inline {
        display: inline-flex;
        align-items: baseline;
        gap: 4px;
        white-space: nowrap;
      }
      .metric-inline .k {
        color: #8b929a;
        font-size: 11px;
      }
      .metric-inline .v {
        color: #e9edf2;
        font-weight: 600;
        font-size: 12px;
      }
      .metric-inline .v.warn { color: #dcb259; }
      .metric-inline .v.good { color: #82b461; }
      .metric-inline .v.bad { color: #d46a5a; }
      .grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      }
      @media (max-width: 640px) {
        .grid { grid-template-columns: 1fr; }
        .col + .col {
          border-left: none !important;
          border-top: 1px solid rgba(255, 255, 255, 0.06);
        }
      }
      .col {
        padding: 9px 12px;
        min-width: 0;
      }
      .col + .col {
        border-left: 1px solid rgba(255, 255, 255, 0.06);
      }
      .col.primary {
        background: rgba(102, 192, 244, 0.055);
        box-shadow: inset 0 2px 0 0 #66c0f4;
      }
      .col-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 3px;
      }
      .col-label {
        font-size: 11px;
        color: #8b929a;
        white-space: nowrap;
      }
      .col.primary .col-label {
        color: #66c0f4;
        font-weight: 600;
      }
      .col-chg {
        font-size: 11px;
        font-variant-numeric: tabular-nums;
        color: #8b929a;
      }
      .col-price {
        font-size: 19px;
        font-weight: 700;
        color: #e9edf2;
        letter-spacing: -0.2px;
        font-variant-numeric: tabular-nums;
        line-height: 1.25;
        margin-bottom: 3px;
        display: flex;
        align-items: baseline;
        gap: 6px;
        flex-wrap: wrap;
      }
      .col-price-sub {
        font-size: 11.5px;
        font-weight: 400;
        color: #7c858f;
      }
      .seg.hidden {
        display: none;
      }
      .col-net {
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: #9aa3ad;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .pnl-pos { color: #82b461; font-weight: 600; }
      .pnl-neg { color: #d46a5a; }
      .pnl-flat { color: #dcb259; }
      .empty-state {
        padding: 12px;
        color: #8b929a;
        font-size: 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      }
      .footer-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 7px 12px;
        background: #11161d;
        flex-wrap: wrap;
      }
      .range-wrap {
        display: flex;
        align-items: center;
        gap: 10px;
        flex: 1 1 260px;
        min-width: 200px;
        font-variant-numeric: tabular-nums;
      }
      .range-edge {
        font-size: 11px;
        color: #8b929a;
        white-space: nowrap;
      }
      .range-track {
        position: relative;
        flex: 1 1 auto;
        height: 14px;
        margin: 0 4px;
        display: flex;
        align-items: center;
      }
      .range-line {
        position: absolute;
        left: 0;
        right: 0;
        height: 3px;
        background: rgba(255, 255, 255, 0.12);
        border-radius: 2px;
      }
      .range-iqr {
        position: absolute;
        height: 5px;
        background: rgba(102, 192, 244, 0.42);
        border-radius: 2px;
      }
      .range-p50 {
        position: absolute;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #66c0f4;
        transform: translateX(-50%);
      }
      .range-be {
        position: absolute;
        width: 2px;
        height: 12px;
        background: #dcb259;
        transform: translateX(-50%);
        border-radius: 1px;
      }
      .range-be.clamped-right::after {
        content: "▸";
        position: absolute;
        right: -7px;
        top: -2px;
        font-size: 10px;
        color: #dcb259;
      }
      .meta-tags {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 11px;
        color: #7c858f;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .meta-badge { color: #dcb259; }
    `;

    function el(tag, attrs = {}, text = null) {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null) continue;
        if (k === 'class') node.className = v;
        else node.setAttribute(k, String(v));
      }
      if (text != null) node.textContent = text;
      return node;
    }

    function createPanelShell() {
      const host = el('div', { id: 'smce-root', 'data-version': VERSION });
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.appendChild(el('style', {}, PANEL_CSS));

      const card = el('div', { class: 'card' });

      // Topbar
      const topbar = el('div', { class: 'topbar' });
      const titleGroup = el('div', { class: 'title-group' });
      const title = el('span', { class: 'title' }, '冷却后出手价预估');
      const itemTag = el('span', { class: 'item-tag' });
      const bucketSelect = el('select', { class: 'bucket-select', title: '切换磨损/款式' });
      bucketSelect.style.display = 'none';
      const collapsedSummary = el('span', { class: 'collapsed-summary' });
      titleGroup.append(title, itemTag, bucketSelect, collapsedSummary);

      const controls = el('div', { class: 'controls' });
      const daySeg = el('div', { class: 'seg', role: 'group', 'aria-label': '冷却天数' });
      const dayButtons = new Map();
      for (const d of COOLDOWN_PRESETS) {
        const btn = el('button', { type: 'button', 'data-days': d }, `${d}天`);
        btn.addEventListener('click', () => {
          state.cooldownDays = d;
          state.userTouchedCooldown = true;
          renderPanel();
        });
        daySeg.appendChild(btn);
        dayButtons.set(d, btn);
      }

      const modeSeg = el('div', { class: 'seg', role: 'group', 'aria-label': '出手方式' });
      const sellBtn = el('button', { type: 'button', title: '按市场价挂卖单排队成交' }, '挂卖');
      const instantBtn = el('button', { type: 'button', title: '按当前买卖价差折算，冷却后直接卖给求购单' }, '秒出');
      sellBtn.addEventListener('click', () => {
        state.exitMode = 'sell';
        savePrefs({ exitMode: 'sell' });
        renderPanel();
      });
      instantBtn.addEventListener('click', () => {
        state.exitMode = 'instant';
        savePrefs({ exitMode: 'instant' });
        renderPanel();
      });
      modeSeg.append(sellBtn, instantBtn);

      const curSeg = el('div', { class: 'seg hidden', role: 'group', 'aria-label': '显示币种' });
      const cnyBtn = el('button', { type: 'button', title: '将所有价格换算为人民币 (CNY) 显示' }, 'CNY');
      const nativeCurBtn = el('button', { type: 'button', title: '按 Steam 页面原币种显示' }, '$');
      cnyBtn.addEventListener('click', () => {
        state.displayCurrency = 'cny';
        savePrefs({ displayCurrency: 'cny' });
        ensureFxRatesLoaded();
        renderPanel();
      });
      nativeCurBtn.addEventListener('click', () => {
        state.displayCurrency = 'native';
        savePrefs({ displayCurrency: 'native' });
        renderPanel();
      });
      curSeg.append(cnyBtn, nativeCurBtn);

      const collapseBtn = el('button', { type: 'button', class: 'collapse-btn', title: '收起 / 展开' }, '▾');
      collapseBtn.addEventListener('click', () => {
        state.collapsed = !state.collapsed;
        savePrefs({ collapsed: state.collapsed });
        renderPanel();
      });

      controls.append(daySeg, modeSeg, curSeg, collapseBtn);
      topbar.append(titleGroup, controls);

      const body = el('div', { class: 'body' });

      // Row 1.5: 挂刀站外网买入价条（命中 smis.club / csqaq.com 缓存时展示）
      const smisRow = el('div', { class: 'smis-row hidden' });
      const smisLeft = el('div', { class: 'smis-left' });
      const smisLabel = el('span', { class: 'field-label' }, '挂刀买价');
      const smisPlatsWrap = el('div', { class: 'smis-left' });
      smisLeft.append(smisLabel, smisPlatsWrap);
      const smisRight = el('div', { class: 'smis-right' });
      const smisAge = el('span', { class: 'smis-age' });
      const smisPlatLink = el('a', { class: 'ext-link', target: '_blank', rel: 'noopener noreferrer' });
      smisPlatLink.style.display = 'none';
      const csqaqSiteLink = el('a', { class: 'ext-link', target: '_blank', rel: 'noopener noreferrer' }, 'csqaq ↗');
      csqaqSiteLink.style.display = 'none';
      const smisSiteLink = el('a', { class: 'ext-link', target: '_blank', rel: 'noopener noreferrer' }, 'smis ↗');
      smisSiteLink.style.display = 'none';
      smisRight.append(smisAge, smisPlatLink, csqaqSiteLink, smisSiteLink);
      smisRow.append(smisLeft, smisRight);

      // Row 2: Buy price + Breakeven / Ratio metrics
      const inputRow = el('div', { class: 'input-row' });
      const buyGroup = el('div', { class: 'buy-group' });
      const buyLabel = el('span', { class: 'field-label' }, '买入价');
      const inputWrap = el('span', { class: 'price-input-wrap' });
      const curSym = el('span', { class: 'cur-sym' }, '$');
      const priceInput = el('input', {
        type: 'text',
        inputmode: 'decimal',
        class: 'price-input',
        'aria-label': '买入价',
      });
      inputWrap.append(curSym, priceInput);

      const btnDirect = el('button', { type: 'button', class: 'quick-btn', title: '按当前 Steam 最低在售价买入' });
      const btnBuyOrder = el('button', { type: 'button', class: 'quick-btn hidden', title: '按当前 Steam 最高求购价 + 1 档挂单买入' });
      const btnSmisLookup = el(
        'a',
        { class: 'quick-btn smis-lookup hidden', target: '_blank', rel: 'noopener noreferrer', title: '打开 smis.club 查询外网买入价，加载后自动回传到本页' },
        'smis查价 ↗',
      );
      const btnCsqaqLookup = el(
        'a',
        { class: 'quick-btn smis-lookup hidden', target: '_blank', rel: 'noopener noreferrer', title: '打开 csqaq.com 查询外网买入价，加载后自动回传到本页' },
        'csqaq查价 ↗',
      );

      priceInput.addEventListener('input', () => {
        const isCnyInput = curSym.textContent === '¥' && !isCnyCurrency(state.currencyCfg);
        const parsed = parseUserPriceToMinor(priceInput.value, isCnyInput ? { strDecimalSymbol: '.' } : state.currencyCfg);
        if (parsed && parsed > 0) {
          if (isCnyInput) {
            state.manualBuyCny = parsed / 100;
            state.customBuyMinor = null;
          } else {
            state.customBuyMinor = parsed;
            state.manualBuyCny = null;
          }
          state.buySource = 'manual';
        } else {
          state.customBuyMinor = null;
          state.manualBuyCny = null;
          state.buySource = 'direct';
        }
        renderPanel({ skipInputSync: true });
      });

      btnDirect.addEventListener('click', () => {
        state.customBuyMinor = null;
        state.manualBuyCny = null;
        state.buySource = 'direct';
        renderPanel();
      });

      btnBuyOrder.addEventListener('click', () => {
        const ob = state.orderbooks.get(state.activeBucketId);
        const step = getCurrencyStep(state.currencyCfg);
        if (ob?.amtMaxBuyOrder > 0) {
          state.customBuyMinor = Math.round(ob.amtMaxBuyOrder) + step.increment;
          state.manualBuyCny = null;
          state.buySource = 'buyorder';
          renderPanel();
        }
      });

      bucketSelect.addEventListener('change', () => {
        if (bucketSelect.value) switchBucket(bucketSelect.value, true);
      });

      buyGroup.append(buyLabel, inputWrap, btnDirect, btnBuyOrder, btnCsqaqLookup, btnSmisLookup);

      const breakevenGroup = el('div', { class: 'breakeven-group' });
      const m1Wrap = el('span', { class: 'metric-inline' });
      const m1Key = el('span', { class: 'k' }, '保本挂单');
      const m1Val = el('span', { class: 'v' }, '--');
      m1Wrap.append(m1Key, m1Val);

      const m2Wrap = el('span', { class: 'metric-inline' });
      const m2Key = el('span', { class: 'k' }, '历史回本率');
      const m2Val = el('span', { class: 'v' }, '--');
      m2Wrap.append(m2Key, m2Val);

      const volWrap = el('span', { class: 'metric-inline' });
      const volKey = el('span', { class: 'k' }, '日均成交');
      const volVal = el('span', { class: 'v' }, '--');
      volWrap.append(volKey, volVal);

      breakevenGroup.append(m1Wrap, m2Wrap, volWrap);
      inputRow.append(buyGroup, breakevenGroup);

      // Row 3: 3-column scenarios
      const grid = el('div', { class: 'grid' });
      const makeCol = (key, defaultLabel, primary) => {
        const col = el('div', { class: primary ? 'col primary' : 'col', 'data-col': key });
        const head = el('div', { class: 'col-head' });
        const label = el('span', { class: 'col-label' }, defaultLabel);
        const chg = el('span', { class: 'col-chg' }, '--');
        head.append(label, chg);
        const price = el('div', { class: 'col-price' });
        const priceMain = el('span', { class: 'col-price-main' }, '--');
        const priceSub = el('span', { class: 'col-price-sub' });
        price.append(priceMain, priceSub);
        const net = el('div', { class: 'col-net' }, '--');
        col.append(head, price, net);
        grid.appendChild(col);
        return { col, label, chg, price, priceMain, priceSub, net };
      };
      const cols = {
        p25: makeCol('p25', '保守 (P25)', false),
        p50: makeCol('p50', '中性预估 (P50)', true),
        p75: makeCol('p75', '乐观 (P75)', false),
      };

      const emptyState = el('div', { class: 'empty-state' });
      emptyState.style.display = 'none';

      // Row 4: Footer distribution bar + meta
      const footerRow = el('div', { class: 'footer-row' });
      const rangeWrap = el('div', { class: 'range-wrap' });
      const rangeLeft = el('span', { class: 'range-edge' }, '--');
      const rangeTrack = el('div', { class: 'range-track' });
      const rangeLine = el('div', { class: 'range-line' });
      const rangeIqr = el('div', { class: 'range-iqr' });
      const rangeP50 = el('div', { class: 'range-p50' });
      const rangeBe = el('div', { class: 'range-be' });
      rangeTrack.append(rangeLine, rangeIqr, rangeP50, rangeBe);
      const rangeRight = el('span', { class: 'range-edge' }, '--');
      rangeWrap.append(rangeLeft, rangeTrack, rangeRight);

      const metaTags = el('div', { class: 'meta-tags' });
      const metaWarn = el('span', { class: 'meta-badge' });
      const metaText = el('span');
      metaTags.append(metaWarn, metaText);

      footerRow.append(rangeWrap, metaTags);
      body.append(smisRow, inputRow, grid, emptyState, footerRow);
      card.append(topbar, body);
      shadow.appendChild(card);

      return {
        host,
        card,
        itemTag,
        bucketSelect,
        collapsedSummary,
        dayButtons,
        sellBtn,
        instantBtn,
        curSeg,
        cnyBtn,
        nativeCurBtn,
        collapseBtn,
        smisRow,
        smisPlatsWrap,
        smisAge,
        smisPlatLink,
        csqaqSiteLink,
        smisSiteLink,
        curSym,
        priceInput,
        btnDirect,
        btnBuyOrder,
        btnCsqaqLookup,
        btnSmisLookup,
        m1Wrap,
        m1Key,
        m1Val,
        m2Wrap,
        m2Key,
        m2Val,
        volWrap,
        volVal,
        grid,
        cols,
        emptyState,
        rangeWrap,
        rangeLeft,
        rangeIqr,
        rangeP50,
        rangeBe,
        rangeRight,
        metaWarn,
        metaText,
      };
    }

    function findMountTarget() {
      const h2List = document.querySelectorAll('h2');
      for (const h2 of h2List) {
        const headerRow = h2.parentElement;
        if (!headerRow) continue;
        const tabs = headerRow.querySelectorAll('[data-selected]');
        if (tabs.length >= 3) {
          const chartBlock = headerRow.parentElement || headerRow;
          if (chartBlock.parentElement) {
            return { parent: chartBlock.parentElement, before: chartBlock };
          }
        }
      }
      const legacyChart = document.getElementById('pricehistory') || document.getElementById('market_commodity_order_spread');
      if (legacyChart?.parentElement) {
        return { parent: legacyChart.parentElement, before: legacyChart };
      }
      return null;
    }

    function isReactHydrated() {
      if (!PAGE_WIN.SSR) return true;
      const probe = document.querySelector('h2') || document.getElementById('CommunityTemplate');
      if (!probe) return false;
      return Object.keys(probe).some(k => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'));
    }

    function canMountSafely() {
      if (isReactHydrated()) return true;
      if (document.readyState === 'complete') {
        markPageLoaded();
        return Date.now() - pageLoadedAt >= 3000;
      }
      return false;
    }

    function ensureMounted() {
      if (!document.body) return false;
      if (!canMountSafely()) return false;
      if (!uiRefs) uiRefs = createPanelShell();
      if (uiRefs.host.isConnected) return true;

      const target = findMountTarget();
      if (!target) return false;
      target.parent.insertBefore(uiRefs.host, target.before);
      return true;
    }

    function syncBucketSelectOptions() {
      if (!uiRefs) return;
      const { bucketSelect, itemTag } = uiRefs;
      const activeBucket = state.buckets.find(b => b.bucket_id === state.activeBucketId);

      if (state.buckets.length > 1) {
        itemTag.style.display = 'none';
        bucketSelect.style.display = '';
        const key = state.buckets.map(b => b.bucket_id).join('|');
        if (bucketSelect.dataset.key !== key) {
          bucketSelect.textContent = '';
          for (const b of state.buckets) {
            const label = b.localized_name_inside_group || b.localized_name || b.bucket_id;
            const opt = el('option', { value: b.bucket_id }, b.strPrice ? `${label} · ${b.strPrice}` : label);
            bucketSelect.appendChild(opt);
          }
          bucketSelect.dataset.key = key;
        }
        if (state.activeBucketId && bucketSelect.value !== state.activeBucketId) {
          bucketSelect.value = state.activeBucketId;
        }
      } else {
        bucketSelect.style.display = 'none';
        itemTag.style.display = '';
        itemTag.textContent = activeBucket?.localized_name || state.activeBucketId || '';
      }
    }

    function ratioTierClass(ratio) {
      if (!Number.isFinite(ratio)) return 'pnl-flat';
      if (ratio <= 0.78) return 'pnl-pos';
      if (ratio <= 0.88) return 'pnl-flat';
      return 'pnl-neg';
    }

    function ratioMetricClass(ratio) {
      if (!Number.isFinite(ratio)) return '';
      if (ratio <= 0.78) return 'good';
      if (ratio <= 0.88) return 'warn';
      return 'bad';
    }

    function renderPanel(opts = {}) {
      if (!uiRefs) return;
      syncBucketSelectOptions();

      const {
        card,
        collapsedSummary,
        dayButtons,
        sellBtn,
        instantBtn,
        curSeg,
        cnyBtn,
        nativeCurBtn,
        collapseBtn,
        smisRow,
        smisPlatsWrap,
        smisAge,
        smisPlatLink,
        csqaqSiteLink,
        smisSiteLink,
        curSym,
        priceInput,
        btnDirect,
        btnBuyOrder,
        btnCsqaqLookup,
        btnSmisLookup,
        m1Wrap,
        m1Key,
        m1Val,
        m2Wrap,
        m2Key,
        m2Val,
        volWrap,
        volVal,
        grid,
        cols,
        emptyState,
        rangeWrap,
        rangeLeft,
        rangeIqr,
        rangeP50,
        rangeBe,
        rangeRight,
        metaWarn,
        metaText,
      } = uiRefs;

      card.classList.toggle('collapsed', state.collapsed);
      collapseBtn.textContent = state.collapsed ? '▸' : '▾';

      for (const [d, btn] of dayButtons.entries()) {
        btn.setAttribute('data-active', String(state.cooldownDays === d));
      }
      sellBtn.setAttribute('data-active', String(state.exitMode === 'sell'));
      instantBtn.setAttribute('data-active', String(state.exitMode === 'instant'));

      const activeBucket = state.buckets.find(b => b.bucket_id === state.activeBucketId) || null;
      const ph = state.priceHistories.get(state.activeBucketId);
      const ob = state.orderbooks.get(state.activeBucketId);
      const cur = state.currencyCfg || {
        strSymbol: '$',
        bSuffixSymbol: false,
        bSpaceForSymbol: false,
        bWholeUnitsOnly: false,
        strDecimalSymbol: '.',
        strThousandsSeparator: ',',
      };
      const step = getCurrencyStep(cur);
      const nativeIsCny = isCnyCurrency(cur);
      if (!nativeIsCny) ensureFxRatesLoaded();

      // 查找挂刀行情站缓存记录
      const smisRec = findSmisRecord(state.smisCache, state.activeBucketId, activeBucket?.localized_name);
      const smisPlats = smisRec ? getSortedSmisPlatforms(smisRec) : [];

      const rawMinSellMinor =
        Number(ob?.amtMinSellOrder) > 0
          ? Math.round(Number(ob.amtMinSellOrder))
          : activeBucket?.min_price
            ? Number(activeBucket.min_price)
            : null;
      const fxInfo = resolveFxCnyPerWallet(cur, smisRec, rawMinSellMinor, state.fxCache);
      const useCnyDisplay = !nativeIsCny && state.displayCurrency === 'cny' && Number(fxInfo.fx) > 0;

      // 顶栏 CNY / 原币切换开关（仅非人民币 Steam 账号且拿到汇率时展示）
      if (!nativeIsCny && fxInfo.fx > 0) {
        curSeg.classList.remove('hidden');
        nativeCurBtn.textContent = cur.strSymbol || fxInfo.code || '原币';
        cnyBtn.setAttribute('data-active', String(useCnyDisplay));
        nativeCurBtn.setAttribute('data-active', String(!useCnyDisplay));
      } else {
        curSeg.classList.add('hidden');
      }

      curSym.textContent = useCnyDisplay ? '¥' : cur.strSymbol || '$';

      const fmtMoney = minor => (useCnyDisplay ? formatCnyFromWalletMinor(minor, fxInfo.fx) : formatMoneyMinor(minor, cur));
      const fmtSigned = minor =>
        useCnyDisplay ? formatSignedCnyFromWalletMinor(minor, fxInfo.fx) : formatSignedMoneyMinor(minor, cur);

      // 决定生效的买入价与来源：首次命中 smis 缓存且用户未手动指定 Steam 直购/求购时，自动选用最低外网平台价
      let activeSmisPlat = null;
      let effectiveBuyMinor = state.customBuyMinor;

      if (smisPlats.length > 0 && fxInfo.fx) {
        if (state.buySource === 'auto') {
          activeSmisPlat = smisPlats[0];
          effectiveBuyMinor = convertCnyToWalletMinor(activeSmisPlat.sellCny, fxInfo.fx, step);
        } else if (state.buySource.startsWith('smis:')) {
          const wantedKey = state.buySource.slice(5);
          activeSmisPlat = smisPlats.find(p => p.key === wantedKey) || smisPlats[0];
          effectiveBuyMinor = convertCnyToWalletMinor(activeSmisPlat.sellCny, fxInfo.fx, step);
        }
      }
      if (state.buySource === 'manual' && state.manualBuyCny > 0 && fxInfo.fx) {
        effectiveBuyMinor = convertCnyToWalletMinor(state.manualBuyCny, fxInfo.fx, step);
      }

      const isExternalBuy = Boolean(activeSmisPlat);

      // 渲染挂刀买入条（命中 smis 缓存时展示）
      if (smisRec && smisPlats.length > 0) {
        smisRow.classList.remove('hidden');
        btnSmisLookup.classList.add('hidden');
        btnCsqaqLookup.classList.add('hidden');

        smisPlatsWrap.textContent = '';
        for (const plat of smisPlats.slice(0, 4)) {
          const isActive = activeSmisPlat?.key === plat.key;
          const btn = el(
            'button',
            {
              type: 'button',
              class: 'plat-btn',
              'data-active': String(isActive),
              'data-plat': plat.key,
            },
            `${plat.label} ${formatCnyMajor(plat.sellCny)}`,
          );
          const tipParts = [`${plat.label} 在售价：${formatCnyMajor(plat.sellCny)}`];
          if (plat.num != null) tipParts.push(`在售 ${plat.num} 件`);
          if (plat.buyCny != null) tipParts.push(`求购 ${formatCnyMajor(plat.buyCny)}`);
          if (!nativeIsCny && fxInfo.fx) {
            const converted = convertCnyToWalletMinor(plat.sellCny, fxInfo.fx, step);
            tipParts.push(`折合原币 ≈ ${formatMoneyMinor(converted, cur)}`);
          }
          btn.title = tipParts.join(' · ');
          btn.addEventListener('click', () => {
            state.buySource = `smis:${plat.key}`;
            state.customBuyMinor = null;
            state.manualBuyCny = null;
            renderPanel();
          });
          smisPlatsWrap.appendChild(btn);
        }

        const ageInfo = formatRelativeAge(smisRec.updateTime, smisRec.syncedAt);
        const srcTag = smisRec.source === 'csqaq' ? 'CSQAQ' : 'SMIS';
        smisAge.textContent = ageInfo.text ? `${srcTag} · ${ageInfo.text}` : srcTag;
        smisAge.className = ageInfo.stale ? 'smis-age stale' : 'smis-age';
        smisAge.title = smisRec.updateTime
          ? `来源：${srcTag}（更新时间：${smisRec.updateTime}）`
          : `来源：${srcTag}`;

        if (activeSmisPlat?.url) {
          smisPlatLink.style.display = '';
          smisPlatLink.href = activeSmisPlat.url;
          smisPlatLink.textContent = `去${activeSmisPlat.label} ↗`;
        } else {
          smisPlatLink.style.display = 'none';
        }
        const smisId = smisRec.smisId || (smisRec.source !== 'csqaq' ? smisRec.id : null);
        if (smisRec.csqaqId) {
          csqaqSiteLink.style.display = '';
          csqaqSiteLink.href = `https://csqaq.com/goods/${smisRec.csqaqId}`;
        } else {
          csqaqSiteLink.style.display = 'none';
        }
        if (smisId || !smisRec.csqaqId) {
          smisSiteLink.style.display = '';
          smisSiteLink.href = smisId ? `https://smis.club/commodity/${smisId}` : 'https://smis.club/exchange';
        } else {
          smisSiteLink.style.display = 'none';
        }
      } else {
        smisRow.classList.add('hidden');
        const lookupName = activeBucket?.localized_name || state.activeBucketId || '';
        if (lookupName) {
          btnCsqaqLookup.classList.remove('hidden');
          btnCsqaqLookup.href = `https://csqaq.com/exchange#smce_q=${encodeURIComponent(lookupName)}`;
          btnSmisLookup.classList.remove('hidden');
          btnSmisLookup.href = `https://smis.club/search#smce_q=${encodeURIComponent(lookupName)}`;
        } else {
          btnCsqaqLookup.classList.add('hidden');
          btnSmisLookup.classList.add('hidden');
        }
      }

      const est = estimateCooldownExit({
        rawPrices: ph?.prices || [],
        orderbook: ob || null,
        bucketMinPriceMinor: activeBucket?.min_price ? Number(activeBucket.min_price) : null,
        cooldownDays: state.cooldownDays,
        customBuyMinor: effectiveBuyMinor,
        exitMode: state.exitMode,
        publisherFeePct: state.publisherFeePct,
        steamFeePct: DEFAULT_STEAM_FEE,
        currencyCfg: cur,
      });

      const showRatioMode =
        isExternalBuy ||
        (state.buySource === 'manual' && est.activeBuyMinor && est.minSellMinor && est.activeBuyMinor < est.minSellMinor * 0.88);

      // 同步买入价输入框
      const isInputFocused = uiRefs.host.shadowRoot?.activeElement === priceInput;
      if (!opts.skipInputSync && !isInputFocused) {
        if (useCnyDisplay) {
          if (activeSmisPlat) {
            priceInput.value = activeSmisPlat.sellCny.toFixed(2);
          } else if (state.buySource === 'manual' && state.manualBuyCny > 0) {
            priceInput.value = state.manualBuyCny.toFixed(2);
          } else if (est.activeBuyMinor) {
            priceInput.value = ((est.activeBuyMinor / 100) * fxInfo.fx).toFixed(2);
          } else {
            priceInput.value = '';
          }
        } else if (est.activeBuyMinor) {
          priceInput.value = cur.bWholeUnitsOnly
            ? String(Math.round(est.activeBuyMinor / 100))
            : (est.activeBuyMinor / 100).toFixed(2);
        } else {
          priceInput.value = '';
        }
      }

      // Steam 快捷买入按钮
      if (est.minSellMinor) {
        btnDirect.classList.remove('hidden');
        btnDirect.textContent = `直购 ${fmtMoney(est.minSellMinor)}`;
        btnDirect.title = useCnyDisplay
          ? `Steam 最低在售价 ${formatMoneyMinor(est.minSellMinor, cur)} ≈ ${fmtMoney(est.minSellMinor)}`
          : '按当前 Steam 最低在售价买入';
        btnDirect.setAttribute('data-active', String(!isExternalBuy && (state.buySource === 'direct' || state.buySource === 'auto')));
      } else {
        btnDirect.classList.add('hidden');
      }

      if (est.quickBuyOrderMinor) {
        btnBuyOrder.classList.remove('hidden');
        btnBuyOrder.textContent = `求购 ${fmtMoney(est.quickBuyOrderMinor)}`;
        btnBuyOrder.title = useCnyDisplay
          ? `Steam 最高求购 + 1 档 ${formatMoneyMinor(est.quickBuyOrderMinor, cur)} ≈ ${fmtMoney(est.quickBuyOrderMinor)}`
          : '按当前 Steam 最高求购价 + 1 档挂单买入';
        btnBuyOrder.setAttribute('data-active', String(state.buySource === 'buyorder'));
      } else {
        btnBuyOrder.classList.add('hidden');
      }

      // 右侧核心指标栏
      m1Val.className = 'v';
      m2Val.className = 'v';
      if (showRatioMode) {
        m1Key.textContent = '静态折率';
        if (est.staticRatio != null) {
          m1Val.textContent = formatDiscountRatio(est.staticRatio);
          m1Val.classList.add(ratioMetricClass(est.staticRatio));
          m1Wrap.title = `按当前基准价 ${fmtMoney(est.exitAnchorMinor)}（${formatMoneyMinor(est.exitAnchorMinor, cur)}）立即出售并扣除 Steam 手续费的理论静态挂刀折率`;
        } else {
          m1Val.textContent = '--';
          m1Wrap.title = '';
        }

        m2Key.textContent = '保本挂单';
        if (est.breakeven && est.breakeven.buyerPays > 0) {
          m2Val.textContent = fmtMoney(est.breakeven.buyerPays);
          m2Wrap.title = useCnyDisplay
            ? `Steam 挂单 ${formatMoneyMinor(est.breakeven.buyerPays, cur)}（约 ${fmtMoney(est.breakeven.buyerPays)}）扣税后净到手恰好等于买入价（1.00 折保本线）`
            : `挂单 ${formatMoneyMinor(est.breakeven.buyerPays, cur)} 扣税后净到手恰好等于买入价（1.00 折保本线）`;
        } else {
          m2Val.textContent = '--';
          m2Wrap.title = '';
        }
      } else {
        m1Key.textContent = '保本挂单';
        if (est.breakeven && est.breakeven.buyerPays > 0) {
          m1Val.textContent = `${fmtMoney(est.breakeven.buyerPays)} (${formatPct(est.breakevenGainPct, true)})`;
          const nativeBeNote = useCnyDisplay ? `（Steam 原币 ${formatMoneyMinor(est.breakeven.buyerPays, cur)}）` : '';
          m1Wrap.title =
            `按 Steam ${Math.round(est.steamFeePct * 100)}% + 游戏 ${Math.round(est.publisherFeePct * 100)}% 手续费计算：` +
            `挂单 ${fmtMoney(est.breakeven.buyerPays)}${nativeBeNote} → 扣税 ${fmtMoney(est.breakeven.steamFee + est.breakeven.publisherFee)} → 净到手 ${fmtMoney(est.breakeven.sellerNet)}`;
        } else {
          m1Val.textContent = '--';
          m1Wrap.title = '';
        }

        m2Key.textContent = '历史回本率';
        if (est.breakevenProb != null) {
          const pct = Math.round(est.breakevenProb * 100);
          m2Val.textContent = `${pct}%`;
          m2Val.classList.add(pct >= 50 ? 'good' : pct >= 25 ? 'warn' : 'bad');
          m2Wrap.title = `统计窗口内，真实持仓 ${est.cooldownDays} 天后净到手 ≥ 当前买入价的加权占比`;
        } else {
          m2Val.textContent = '--';
          m2Wrap.title = '';
        }
      }

      // 日均成交量
      volVal.className = 'v';
      if (est.avgDailyVol30d > 0) {
        const volStr = est.avgDailyVol30d >= 10 ? Math.round(est.avgDailyVol30d).toLocaleString() : est.avgDailyVol30d.toFixed(1);
        volVal.textContent = `${volStr} 件`;
        if (est.avgDailyVol30d < 3) volVal.classList.add('warn');
        volWrap.title = `近 30 天平均每日成交约 ${volStr} 件` + (est.avgDailyVol30d < 3 ? '（成交偏稀，挂卖可能需要较久）' : '');
      } else {
        volVal.textContent = '--';
        volWrap.title = '';
      }

      // 折叠态单行摘要
      if (est.scenarios) {
        const s50 = est.scenarios.p50;
        const nativeTag = useCnyDisplay ? ` (${formatMoneyMinor(s50.listMinor, cur)})` : '';
        if (showRatioMode && s50.discountRatio != null) {
          const srcText = activeSmisPlat ? `${activeSmisPlat.label} ${formatCnyMajor(activeSmisPlat.sellCny)}` : `买入 ${fmtMoney(est.activeBuyMinor)}`;
          collapsedSummary.textContent = `${srcText} → ${est.cooldownDays}天后中性 ${fmtMoney(s50.listMinor)}${nativeTag} · 到手 ${fmtMoney(s50.netMinor)} (${formatDiscountRatio(s50.discountRatio)})`;
        } else {
          collapsedSummary.textContent = `${est.cooldownDays}天后中性 ${fmtMoney(s50.listMinor)}${nativeTag} · 到手 ${fmtMoney(s50.netMinor)} (${formatPct(s50.profitPct, true)}) · 保本 ${fmtMoney(est.breakeven?.buyerPays)}`;
        }
      } else if (state.loadingBucket) {
        collapsedSummary.textContent = '正在加载行情数据…';
      } else {
        collapsedSummary.textContent = `样本不足 · 保本 ${fmtMoney(est.breakeven?.buyerPays)}`;
      }

      // 三档预估
      if (est.insufficient) {
        grid.style.display = 'none';
        emptyState.style.display = '';
        rangeWrap.style.visibility = 'hidden';
        emptyState.textContent = state.loadingBucket
          ? '正在拉取该款式的历史成交与盘口数据…'
          : `历史有效成交样本不足（仅 ${est.sampleCount} 组），暂不输出统计区间，可参考上方保本挂单价。`;
      } else {
        grid.style.display = '';
        emptyState.style.display = 'none';
        rangeWrap.style.visibility = 'visible';

        const renderCol = (key, sc) => {
          const ref = cols[key];
          ref.chg.textContent = formatPct(sc.returnPct, true);
          ref.priceMain.textContent = fmtMoney(sc.listMinor);
          if (useCnyDisplay) {
            ref.priceSub.textContent = formatMoneyMinor(sc.listMinor, cur);
            ref.priceSub.style.display = '';
          } else {
            ref.priceSub.textContent = '';
            ref.priceSub.style.display = 'none';
          }
          ref.net.textContent = '';

          const netLabel = el('span', {}, `到手 ${fmtMoney(sc.netMinor)}`);
          ref.net.appendChild(netLabel);

          if (showRatioMode && sc.discountRatio != null) {
            const cls = ratioTierClass(sc.discountRatio);
            const ratioSpan = el('span', { class: cls }, ` · ${formatDiscountRatio(sc.discountRatio)}`);
            ref.net.appendChild(ratioSpan);
          } else if (sc.profitMinor != null && sc.profitPct != null) {
            const cls = sc.profitMinor > 0 ? 'pnl-pos' : sc.profitMinor < 0 ? 'pnl-neg' : 'pnl-flat';
            const pnlSpan = el(
              'span',
              { class: cls },
              ` (${fmtSigned(sc.profitMinor)} / ${formatPct(sc.profitPct, true)})`,
            );
            ref.net.appendChild(pnlSpan);
          }

          const origNote = useCnyDisplay
            ? `（原币挂单 ${formatMoneyMinor(sc.listMinor, cur)} → 净到手 ${formatMoneyMinor(sc.netMinor, cur)}）`
            : '';
          const tip = [
            `${sc.label}：预估挂单 ${fmtMoney(sc.listMinor)}，扣税 ${fmtMoney(sc.steamFee + sc.publisherFee)} 后净到手 ${fmtMoney(sc.netMinor)}${origNote}`,
          ];
          if (sc.discountRatio != null) {
            tip.push(`对应挂刀折率：${sc.discountRatio.toFixed(3)} 折（净增 Steam 余额 ${fmtSigned(sc.profitMinor)}）`);
          }
          ref.col.title = tip.join('\n');
        };

        renderCol('p25', est.scenarios.p25);
        renderCol('p50', est.scenarios.p50);
        renderCol('p75', est.scenarios.p75);

        const p10 = est.scenarios.p10.listMinor;
        const p25 = est.scenarios.p25.listMinor;
        const p50 = est.scenarios.p50.listMinor;
        const p75 = est.scenarios.p75.listMinor;
        const p90 = est.scenarios.p90.listMinor;
        const span = Math.max(1, p90 - p10);
        const pctPos = v => Math.max(0, Math.min(100, ((v - p10) / span) * 100));

        rangeLeft.textContent = `P10 ${fmtMoney(p10)}`;
        rangeRight.textContent = `P90 ${fmtMoney(p90)}`;
        rangeIqr.style.left = `${pctPos(p25)}%`;
        rangeIqr.style.width = `${Math.max(2, pctPos(p75) - pctPos(p25))}%`;
        rangeP50.style.left = `${pctPos(p50)}%`;

        if (est.breakeven && est.breakeven.buyerPays > 0) {
          rangeBe.style.display = '';
          const rawBe = ((est.breakeven.buyerPays - p10) / span) * 100;
          rangeBe.style.left = `${Math.max(0, Math.min(100, rawBe))}%`;
          rangeBe.classList.toggle('clamped-right', rawBe > 100);
          rangeBe.title = useCnyDisplay
            ? `保本挂单线：${fmtMoney(est.breakeven.buyerPays)}（Steam 原币 ${formatMoneyMinor(est.breakeven.buyerPays, cur)}）`
            : `保本挂单线：${formatMoneyMinor(est.breakeven.buyerPays, cur)}`;
        } else {
          rangeBe.style.display = 'none';
        }
      }

      // 底部元信息
      const warnings = [];
      if (est.askDiverged) warnings.push('卖一偏离近期成交');
      if (est.spreadRatio != null && est.spreadRatio >= 0.15) warnings.push(`价差 ${(est.spreadRatio * 100).toFixed(0)}%`);
      if (est.exitMode === 'instant' && est.maxBuyMinor) warnings.push('按求购折算');
      if (!nativeIsCny && fxInfo.fx && (useCnyDisplay || isExternalBuy)) {
        const unitLabel = cur.strSymbol || fxInfo.code || '';
        const fxTag = fxInfo.fx < 0.1
          ? `100${unitLabel}≈¥${(fxInfo.fx * 100).toFixed(2)}`
          : `1${unitLabel}≈¥${fxInfo.fx.toFixed(2)}`;
        warnings.push(fxTag);
      }
      metaWarn.textContent = warnings.join(' · ');
      metaWarn.style.display = warnings.length ? '' : 'none';

      const winLabel = est.usedWindowDays > 0 ? `近${est.usedWindowDays}天` : '全历史';
      const unlockStr = `${est.unlockDate.getMonth() + 1}/${est.unlockDate.getDate()}`;
      metaText.textContent = `${winLabel} ${est.sampleCount}组 · 约 ${unlockStr} 解封`;

      const tipLines = [
        `估算口径：基于该物品 ${winLabel} 指数加权真实持仓 ${est.cooldownDays} 天涨跌幅分位数`,
        `手续费：Steam ${Math.round(est.steamFeePct * 100)}% + 游戏 ${Math.round(est.publisherFeePct * 100)}%`,
      ];
      if (!nativeIsCny && fxInfo.fx) {
        const srcName = fxInfo.source === 'market' ? 'open.er-api.com 实时汇率' : '挂刀站 Steam 售价参考折算';
        tipLines.push(`汇率换算：1 ${fxInfo.code} = ¥${fxInfo.fx.toFixed(4)}（${srcName}${fxInfo.updatedAt ? `，${fxInfo.updatedAt}` : ''}）`);
      }
      if (est.vwap7dMinor) tipLines.push(`近 7 天成交均价：${fmtMoney(est.vwap7dMinor)}`);
      if (est.vwap30dMinor) tipLines.push(`近 30 天成交均价：${fmtMoney(est.vwap30dMinor)}`);
      if (est.spreadRatio != null) {
        tipLines.push(
          `当前盘口：卖一 ${fmtMoney(est.minSellMinor)} / 买一 ${fmtMoney(est.maxBuyMinor)}（价差 ${(est.spreadRatio * 100).toFixed(1)}%）`,
        );
      }
      metaText.title = tipLines.join('\n');
    }

    function boot() {
      if (document.readyState === 'complete') {
        markPageLoaded();
      } else {
        PAGE_WIN.addEventListener('load', markPageLoaded, { once: true });
      }
      hydrateFromSsr();
      if (ensureMounted()) renderPanel();

      if (!mountObserver && document.body) {
        mountObserver = new MutationObserver(() => {
          if (!canMountSafely()) return;
          if (!uiRefs?.host?.isConnected) {
            scheduleRender(50);
            return;
          }
          if (state.buckets.length > 1) {
            const domBucket = detectSelectedBucketFromDom();
            if (domBucket && domBucket !== state.lastSeenDomBucket) {
              scheduleRender(40);
            }
          }
        });
        mountObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-selected', 'aria-checked'],
        });
      }

      let attempts = 0;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        attempts += 1;
        if (!state.ssrHydrated) hydrateFromSsr();
        if (canMountSafely() && ensureMounted() && state.ssrHydrated) {
          renderPanel();
          clearInterval(pollTimer);
          pollTimer = null;
        } else if (attempts >= 150) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }, 200);
    }

    let cacheListenerId = null;
    if (typeof GM_addValueChangeListener === 'function') {
      try {
        cacheListenerId = GM_addValueChangeListener(SMIS_CACHE_KEY, (_name, _oldVal, newVal) => {
          if (newVal && typeof newVal === 'object' && newVal.items) {
            state.smisCache = newVal;
            scheduleRender(20);
          }
        });
      } catch {
        /* 忽略 */
      }
    }

    function teardown() {
      if (renderTimer) clearTimeout(renderTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (mountObserver) mountObserver.disconnect();
      PAGE_WIN.removeEventListener('popstate', onLocationOrHistoryChange);
      if (cacheListenerId != null && typeof GM_removeValueChangeListener === 'function') {
        try {
          GM_removeValueChangeListener(cacheListenerId);
        } catch {
          /* 忽略 */
        }
      }
      if (uiRefs?.host?.parentElement) uiRefs.host.remove();
      uiRefs = null;
    }

    PAGE_WIN.__smceTeardown = teardown;

    if (typeof GM_registerMenuCommand === 'function') {
      try {
        GM_registerMenuCommand('展开 / 收起预估面板', () => {
          state.collapsed = !state.collapsed;
          savePrefs({ collapsed: state.collapsed });
          renderPanel();
        });
        GM_registerMenuCommand('打开挂刀行情站（smis.club/exchange）', () => {
          PAGE_WIN.open('https://smis.club/exchange', '_blank', 'noopener,noreferrer');
        });
        GM_registerMenuCommand('打开 CSQAQ 挂刀行情（csqaq.com/exchange）', () => {
          PAGE_WIN.open('https://csqaq.com/exchange', '_blank', 'noopener,noreferrer');
        });
        GM_registerMenuCommand('重置买入价为默认', () => {
          state.customBuyMinor = null;
          state.manualBuyCny = null;
          state.buySource = 'auto';
          renderPanel();
        });
      } catch {
        /* 忽略 */
      }
    }

    installNetworkAndHistoryHooks();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  }
})();
