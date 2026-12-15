'use client';

import { useEffect, useState } from 'react';

let cachedPrice: number | null = null;
let inFlight: Promise<number | null> | null = null;

async function fetchEthPriceOnce(): Promise<number | null> {
  if (cachedPrice !== null) return cachedPrice;
  if (inFlight) return inFlight;

  inFlight = fetch('/api/eth-price')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const price = data?.ethereum?.usd ?? null;
      if (price) cachedPrice = price;
      inFlight = null;
      return price as number | null;
    })
    .catch(() => {
      inFlight = null;
      return null;
    });

  return inFlight;
}

export function useEthPrice(): number | null {
  const [price, setPrice] = useState<number | null>(cachedPrice);

  useEffect(() => {
    if (cachedPrice !== null) {
      setPrice(cachedPrice);
      return;
    }
    fetchEthPriceOnce().then(setPrice);
  }, []);

  return price;
}
