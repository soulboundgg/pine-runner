// SPDX-License-Identifier: AGPL-3.0-only
import type { MarketDataFetcher, SharedMarketCache } from "../../market-cache.ts";
import type { VenueProvider } from "./base.ts";
import { BinancePerpProvider } from "./binance.ts";
import { LighterProvider } from "./lighter.ts";
import { PacificaProvider } from "./pacifica.ts";
import type { HistoryWindow, Venue } from "./types.ts";

export type ProviderFactory = (venue: Venue, window: HistoryWindow) => VenueProvider;

const PROVIDERS: Record<
  Venue,
  (window: HistoryWindow, sharedCache?: SharedMarketCache) => VenueProvider
> = {
  pacifica: (window, sharedCache) =>
    new PacificaProvider(window, undefined, undefined, sharedCache),
  lighter: (window, sharedCache) => new LighterProvider(window, undefined, sharedCache),
  binance: (window, sharedCache) => new BinancePerpProvider(window, undefined, sharedCache),
};

export const venueProvider: ProviderFactory = (venue, window) => PROVIDERS[venue](window);

export function createVenueProviderWithCache(sharedCache?: SharedMarketCache): ProviderFactory {
  return (venue, window) => PROVIDERS[venue](window, sharedCache);
}

export function createVenueMarketFetcher(): MarketDataFetcher {
  const placeholderWindow: HistoryWindow = {
    chartTimeframe: "60",
    chartFrom: 0,
    higherTimeframeFrom: 0,
    until: 0,
  };
  const providers: Record<Venue, VenueProvider> = {
    pacifica: new PacificaProvider(placeholderWindow),
    lighter: new LighterProvider(placeholderWindow),
    binance: new BinancePerpProvider(placeholderWindow),
  };
  return {
    fetchBars: (venue, symbol, timeframe, from, to, live) =>
      providers[venue].loadRawTimeframeBars(symbol, timeframe, from, to, live),
    fetchBarBlock: (venue, symbol, timeframe, from, to) =>
      providers[venue].loadRawBlock(symbol, timeframe, from, to),
    fetchMarket: (venue, symbol) => providers[venue].loadRawMarket(symbol),
    fetchFunding: (venue, symbol, from, to) => providers[venue].loadRawFunding(symbol, from, to),
  };
}
