/** The id a request to the runtime carries, so its answer can be told from an earlier one's. */
export const createRequestId = (): string => {
  // `randomUUID` exists only in a secure context, which a page opened over the local network is not.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const octets = Array.from(crypto.getRandomValues(new Uint8Array(16)), (octet, index) => {
    if (index === 6) return (octet & 0x0f) | 0x40;
    return index === 8 ? (octet & 0x3f) | 0x80 : octet;
  });
  const hex = octets.map((octet) => octet.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
