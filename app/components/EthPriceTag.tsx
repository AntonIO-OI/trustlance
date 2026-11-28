'use client';

import { useEthPrice } from '../hooks/useEthPrice';

interface EthPriceTagProps {
  /** ETH amount as a number or numeric string */
  eth: number | string;
  /** Extra className for the wrapper span */
  className?: string;
}

/**
 * Renders "{eth} ETH" and, once the live rate is available,
 * appends "≈ $X,XXX" in a muted secondary colour.
 */
export default function EthPriceTag({ eth, className = '' }: EthPriceTagProps) {
  const rate = useEthPrice();
  const amount = typeof eth === 'string' ? parseFloat(eth) : eth;
  const usd = rate && !isNaN(amount) ? amount * rate : null;

  return (
    <span className={className}>
      <span className="font-semibold">{eth} ETH</span>
      {usd !== null && (
        <span className="text-gray-400 font-normal ml-1 text-sm">
          ≈&nbsp;${usd.toLocaleString('en-US', { maximumFractionDigits: 0 })}
        </span>
      )}
    </span>
  );
}
