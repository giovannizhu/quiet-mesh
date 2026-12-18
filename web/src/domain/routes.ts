export function networkHref(networkId: string): string {
  return process.env.NEXT_PUBLIC_API_MODE === "mock"
    ? `/network/?id=${encodeURIComponent(networkId)}`
    : `/network/${networkId}`;
}

export function accessHref(publicRef: string): string {
  return process.env.NEXT_PUBLIC_API_MODE === "mock"
    ? `/access/?ref=${encodeURIComponent(publicRef)}`
    : `/access/${publicRef}`;
}
