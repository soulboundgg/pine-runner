// SPDX-License-Identifier: AGPL-3.0-only
import type { VenueProvider } from "./base.ts";
import { BinancePerpProvider } from "./binance.ts";
import { LighterProvider } from "./lighter.ts";
import { PacificaProvider } from "./pacifica.ts";
import type { HistoryWindow, Venue } from "./types.ts";

export type ProviderFactory = (venue: Venue, window: HistoryWindow) => VenueProvider;

const PROVIDERS: Record<Venue, (window: HistoryWindow) => VenueProvider> = {
  pacifica: (window) => new PacificaProvider(window),
  lighter: (window) => new LighterProvider(window),
  binance: (window) => new BinancePerpProvider(window),
};

export const venueProvider: ProviderFactory = (venue, window) => PROVIDERS[venue](window);
