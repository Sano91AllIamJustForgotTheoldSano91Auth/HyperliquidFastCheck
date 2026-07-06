(() => {
  'use strict';

  // ---------- Config ----------
  const API_URL = 'https://api.hyperliquid.xyz/info';
  const CANDLE_COUNT = 500;
  const INTERVALS = { w: '1w', d: '1d', h2: '2h' };
  const INTERVAL_MS = {
    '1w': 7 * 24 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
    '2h': 2 * 60 * 60 * 1000,
  };
  const INITIAL_BATCH = 20;
  const PREFETCH_BATCH = 10;
  const PREFETCH_BUFFER = 5; // trigger next batch when this many unfetched tokens remain ahead
  const MAX_CONCURRENT_REQUESTS = 6;
  const REQUEST_TIMEOUT_MS = 12000;
  const MAX_RETRIES = 2;

  // ---------- Tiny priority request queue (concurrency-limited) ----------
  class RequestQueue {
    constructor(maxConcurrent) {
      this.maxConcurrent = maxConcurrent;
      this.active = 0;
      this.queue = [];
    }
    add(taskFn, priority = false) {
      return new Promise((resolve, reject) => {
        const item = { taskFn, resolve, reject };
        if (priority) this.queue.unshift(item);
        else this.queue.push(item);
        this._next();
      });
    }
    _next() {
      if (this.active >= this.maxConcurrent || this.queue.length === 0) return;
      const { taskFn, resolve, reject } = this.queue.shift();
      this.active++;
      taskFn().then(resolve, reject).finally(() => {
        this.active--;
        this._next();
      });
    }
  }
  const requestQueue = new RequestQueue(MAX_CONCURRENT_REQUESTS);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function postInfo(body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchUniverse() {
    const data = await postInfo({ type: 'meta' });
    return data.universe.filter((a) => !a.isDelisted).map((a) => a.name);
  }

  async function fetchCandlesRaw(coin, interval) {
    const endTime = Date.now();
    const startTime = endTime - INTERVAL_MS[interval] * CANDLE_COUNT;
    const raw = await postInfo({
      type: 'candleSnapshot',
      req: { coin, interval, startTime, endTime },
    });
    return raw.map((c) => ({
      time: Math.floor(c.t / 1000),
      open: parseFloat(c.o),
      high: parseFloat(c.h),
      low: parseFloat(c.l),
      close: parseFloat(c.c),
    }));
  }

  async function fetchCandlesWithRetry(coin, interval, attempt = 0) {
    try {
      return await fetchCandlesRaw(coin, interval);
    } catch (e) {
      if (attempt < MAX_RETRIES) {
        await sleep(500 * (attempt + 1));
        return fetchCandlesWithRetry(coin, interval, attempt + 1);
      }
      throw e;
    }
  }

  // ---------- Data cache ----------
  // coin -> Promise<{ w: Candle[], d: Candle[], h2: Candle[] }>
  const cache = new Map();

  function getTokenData(coin, priority = false) {
    if (cache.has(coin)) return cache.get(coin);
    const promise = Promise.all([
      requestQueue.add(() => fetchCandlesWithRetry(coin, INTERVALS.w), priority),
      requestQueue.add(() => fetchCandlesWithRetry(coin, INTERVALS.d), priority),
      requestQueue.add(() => fetchCandlesWithRetry(coin, INTERVALS.h2), priority),
    ]).then(([w, d, h2]) => ({ w, d, h2 }));
    cache.set(coin, promise);
    return promise;
  }

  // ---------- UI state ----------
  const els = {
    prevBtn: document.getElementById('prevBtn'),
    nextBtn: document.getElementById('nextBtn'),
    tokenName: document.getElementById('tokenName'),
    tokenIndex: document.getElementById('tokenIndex'),
    status: document.getElementById('status'),
    loadingOverlay: document.getElementById('loadingOverlay'),
    loadingText: document.getElementById('loadingText'),
  };

  let universe = [];
  let currentIndex = 0;
  let fetchedUpTo = 0; // exclusive upper bound of indices whose fetch has been triggered
  let navLoadingCoin = null;
  let bgPending = 0;
  let renderToken = 0;

  function setLoadingText(text) {
    els.loadingText.textContent = text;
  }
  function hideLoadingOverlay() {
    els.loadingOverlay.classList.add('hidden');
  }
  function updateStatus() {
    if (navLoadingCoin) {
      els.status.textContent = `Loading ${navLoadingCoin}…`;
    } else if (bgPending > 0) {
      els.status.textContent = `Fetching ${bgPending} in background…`;
    } else {
      els.status.textContent = '';
    }
  }
  function updateTokenLabel() {
    els.tokenName.textContent = universe[currentIndex];
    els.tokenIndex.textContent = `${currentIndex + 1} / ${universe.length}`;
  }
  function updateNavButtons() {
    els.prevBtn.disabled = currentIndex <= 0;
    els.nextBtn.disabled = currentIndex >= universe.length - 1;
  }

  function loadInBackground(coin) {
    if (cache.has(coin)) return;
    bgPending++;
    updateStatus();
    getTokenData(coin, false)
      .catch((e) => console.error(`Background load failed for ${coin}:`, e))
      .finally(() => {
        bgPending--;
        updateStatus();
      });
  }

  function triggerPrefetch(startIdx, endIdxExclusive) {
    for (let i = startIdx; i < endIdxExclusive; i++) {
      loadInBackground(universe[i]);
    }
  }

  function ensurePrefetch() {
    if (fetchedUpTo >= universe.length) return;
    if (currentIndex >= fetchedUpTo - PREFETCH_BUFFER) {
      const start = fetchedUpTo;
      const end = Math.min(universe.length, start + PREFETCH_BATCH);
      fetchedUpTo = end;
      triggerPrefetch(start, end);
    }
  }

  // ---------- Charts ----------
  const chartTheme = {
    layout: { background: { color: '#161b22' }, textColor: '#c9d1d9' },
    grid: { vertLines: { color: '#21262d' }, horzLines: { color: '#21262d' } },
    rightPriceScale: { borderColor: '#30363d' },
    timeScale: { borderColor: '#30363d', timeVisible: true, secondsVisible: false },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    autoSize: true,
  };

  function makeChart(containerId) {
    const container = document.getElementById(containerId);
    const chart = LightweightCharts.createChart(container, chartTheme);
    const series = chart.addCandlestickSeries({
      upColor: '#3fb950',
      downColor: '#f85149',
      borderVisible: false,
      wickUpColor: '#3fb950',
      wickDownColor: '#f85149',
    });
    return { chart, series };
  }

  let weekly, daily, h2;

  function renderSeries(chartObj, data) {
    chartObj.series.setData(data);
    // Panning/zooming (dragging the price axis, scroll-zooming the time axis)
    // overrides auto-scale/auto-fit as sticky chart-level state that survives
    // setData(). Reset both explicitly so every token starts from the same view.
    chartObj.series.priceScale().applyOptions({ autoScale: true });
    chartObj.chart.timeScale().resetTimeScale();
    chartObj.chart.timeScale().fitContent();
  }

  async function renderCurrent() {
    const myToken = ++renderToken;
    const coin = universe[currentIndex];
    updateTokenLabel();
    updateNavButtons();

    const loadingTimer = setTimeout(() => {
      if (myToken === renderToken) {
        navLoadingCoin = coin;
        updateStatus();
      }
    }, 150);

    try {
      const data = await getTokenData(coin, true);
      clearTimeout(loadingTimer);
      if (myToken !== renderToken) return; // stale nav, a newer request superseded this one
      renderSeries(weekly, data.w);
      renderSeries(daily, data.d);
      renderSeries(h2, data.h2);
      navLoadingCoin = null;
      updateStatus();
    } catch (e) {
      clearTimeout(loadingTimer);
      console.error(`Failed to load ${coin}:`, e);
      if (myToken === renderToken) {
        navLoadingCoin = null;
        els.status.textContent = `Failed to load ${coin} — try again`;
      }
    }
  }

  function goToIndex(newIndex) {
    if (newIndex < 0 || newIndex >= universe.length) return;
    currentIndex = newIndex;
    ensurePrefetch();
    renderCurrent();
  }

  els.nextBtn.addEventListener('click', () => goToIndex(currentIndex + 1));
  els.prevBtn.addEventListener('click', () => goToIndex(currentIndex - 1));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') goToIndex(currentIndex + 1);
    else if (e.key === 'ArrowLeft') goToIndex(currentIndex - 1);
  });

  // ---------- Bootstrap ----------
  async function init() {
    try {
      setLoadingText('Fetching token universe…');
      universe = await fetchUniverse();
      if (universe.length === 0) throw new Error('No perpetual tokens returned by Hyperliquid');

      weekly = makeChart('chartWeekly');
      daily = makeChart('chartDaily');
      h2 = makeChart('chart2h');

      const initialCount = Math.min(INITIAL_BATCH, universe.length);
      fetchedUpTo = initialCount;

      setLoadingText(`Loading ${universe[0]}…`);
      currentIndex = 0;
      await renderCurrent();
      hideLoadingOverlay();

      // Load the rest of the initial batch in the background.
      for (let i = 1; i < initialCount; i++) {
        loadInBackground(universe[i]);
      }
    } catch (e) {
      console.error(e);
      setLoadingText(`Error: ${e.message}. Reload the page to try again.`);
    }
  }

  init();
})();
