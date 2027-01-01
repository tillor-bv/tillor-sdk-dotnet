# Changelog

## 0.13.4 (2027-01-01)

- Sync with API spec c6098fd8c417 (info.version 1.0.0).

## 0.13.3 (2027-01-01)

- Sync with API spec 89b99436a484 (info.version 1.0.0).

## 0.13.2 (2027-01-01)

- Sync with API spec 79a0d6c7f7f8 (info.version 1.0.0).

## 0.13.1 (2026-12-31)

- Sync with API spec 6e1fab08cd27 (info.version 1.0.0).
- Added: PATCH /orgs/{organizationId}/products/{productId}/price-changes/{id}.

## 0.13.0 (2026-12-31)

- Sync with API spec 75c452937be3 (info.version 1.0.0).
- Breaking: 7 change(s) found by oasdiff and in the SDK names, e.g. GET /orgs/{organizationId}/organization-settings: removed the required property `pausePrintQueueDuringSchoolHolidays` from the response with the `200` status.

## 0.12.1 (2026-12-24)

- Sync with API spec 71e461433303 (info.version 1.0.0).

## 0.12.0 (2026-12-19)

- Sync with API spec bf5f7d6020e4 (info.version 1.0.0).
- Breaking: 69 change(s) found by oasdiff and in the SDK names, e.g. POST /orgs/{organizationId}/comments: removed the required property `createdBy/email` from the response with the `200` status.
- Added: GET /orgs/{organizationId}/task-shares, POST /orgs/{organizationId}/task-shares/{id}/revoke, POST /orgs/{organizationId}/webhooks/{id}/rotate-secret.

## 0.11.0 (2026-12-19)

- Sync with API spec 8b3e5fb3273b (info.version 1.0.0).
- Breaking: 818 change(s) found by oasdiff and in the SDK names, e.g. GET /account/me: the security scope `tillor:api` was added to the endpoint's security scheme `OAuth2`.
- Added: GET /orgs/{organizationId}/connector-device-keys/overview, POST /orgs/{organizationId}/connector-device-key-requests/{id}/approve, POST /orgs/{organizationId}/connector-device-key-requests/{id}/reject.

## 0.10.0 (2026-12-19)

- Sync with API spec 2ba5d2b7d9af (info.version 1.0.0).
- Breaking: 127 change(s) found by oasdiff and in the SDK names, e.g. GET /orgs/{organizationId}/access-controllers: added the new `CONNECTOR_DEVICE_KEY_ADOPTED` enum value to the `items/items/eventLogs/items/type` response property for the response status `200`.
- Added: GET /orgs/{organizationId}/connector-device-keys, POST /orgs/{organizationId}/connector-device-keys, POST /orgs/{organizationId}/connector-device-keys/{id}/revoke.

## 0.9.1 (2026-12-19)

- Sync with API spec 2db2a0f0c1c0 (info.version 1.0.0).

## 0.9.0 (2026-12-18)

- Sync with API spec b2d1a292bab3 (info.version 1.0.0).
- Breaking: 1 change(s) found by oasdiff and in the SDK names, e.g. POST /orgs/{organizationId}/terminals/{terminalId}/payments: the `amount` request property's exclusiveMinimum was set to `0.00`.

## 0.8.2 (2026-12-17)

- Sync with API spec 46fc402d0ba7 (info.version 1.0.0).

## 0.8.1 (2026-12-17)

- Sync with API spec 190e8ac25147 (info.version 1.0.0).

## 0.8.0 (2026-12-17)

- Sync with API spec ac342bfa996a (info.version 1.0.0).
- Breaking: 10 change(s) found by oasdiff and in the SDK names, e.g. GET /orgs/{organizationId}/controller-starts: added the new `NO_TARIFF` enum value to the `items/items/refusedReason` response property for the response status `200`.

## 0.7.0 (2026-12-16)

- Sync with API spec 298e5e266ebc (info.version 1.0.0).
- Breaking: 1084 change(s) found by oasdiff and in the SDK names, e.g. POST /account/update-phone: request property `phone` list-of-types was narrowed by removing types `null` from media type `application/json`.

## 0.6.0 (2026-12-16)

- Sync with API spec 235cabddd10b (info.version 1.0.0).
- Breaking: 6 change(s) found by oasdiff and in the SDK names, e.g. POST /orgs/{organizationId}/invoices/{invoiceId}/payment-link: the `amount` request property's exclusiveMinimum was set to `0.00`.
- Added: GET /orgs/{organizationId}/nfc-tags/{nfcTagId}/top-up/{paymentId}.

## 0.5.0 (2026-12-16)

- Sync with API spec 51932578898f (info.version 1.0.0).
- Breaking: 306 change(s) found by oasdiff and in the SDK names, e.g. GET /orgs/{organizationId}/controller-starts: added the new `NOT_ALLOWED_HERE` enum value to the `items/items/refusedReason` response property for the response status `200`.

## 0.4.0 (2026-12-16)

- Sync with API spec fbc82412b2ce (info.version 1.0.0).
- Breaking: 3 change(s) found by oasdiff, e.g. walletPass.downloadAccessMethodGoogle now returns the redirect URL.

## 0.3.1 (2026-12-16)

- Security: with the default `SocketsHttpHandler`, a file redirect (`Documents.GetPdfAsync`, `GetDownloadAsync`) sent the `X-Api-Key` header to the storage host as well, because the handler followed the redirect itself. The SDK now turns `AllowAutoRedirect` off on a `SocketsHttpHandler` or `HttpClientHandler`, so its own redirect handling keeps credentials on the API host.
- An empty `include` or `fields` list is left out instead of throwing. An empty filter list still throws, because leaving a filter out widens the result.
- `BaseUrl` is the API root as given. Only the bare `https://tillor.eu` gets `/api`; any other host (staging, `https://tillor.test`) needs its own `/api` path, now stated in the README. A base with a query or fragment is refused.
- Operations marked `x-tillor-sdk.redirect: "location"` in the spec return the URL their redirect points at instead of following it. No operation is marked yet; when the spec marks one, the sync counts it as a breaking change.

## 0.3.0 (2026-12-16)

- Breaking: each operation takes its own query class (`Tillor.Queries`) typed from the spec; parameters with several shapes take a `Filter` (`Filter.In`, `Filter.NotIn`, `Filter.Range`, `Filter.Null`, implicit from strings, lists and numbers).
- Fix: deepObject query parameters (`metadata`, `{in, notIn}`, `{from, to}`, numeric ranges) were silently left out of the request. They are now sent in the bracket notation the API reads (`metadata[externalShiftId]=…`, `status[in][0]=…`), and a value a query string cannot carry throws instead of being dropped.
- Breaking: free-form JSON (`Metadata`, custom fields, `AdditionalData`) is a `JsonElement` instead of Kiota's `UntypedNode`.
- `BaseUrl` accepts `https://tillor.eu/api` or any base with a path.
- An operation the API answers with a redirect (a document's PDF or download) follows it and returns the file; credentials stay on the API host.

## 0.1.0

- First release, generated from the Tillor API spec.
