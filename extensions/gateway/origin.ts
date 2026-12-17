export const GATEWAY_ORIGIN_ERROR = "Gateway URL must be an HTTPS origin without path, query, or credentials.";

export function parseGatewayOrigin(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new Error(GATEWAY_ORIGIN_ERROR, { cause });
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(GATEWAY_ORIGIN_ERROR);
  }
  return url;
}
