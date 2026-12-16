# Changelog

## 0.3.0 (2026-12-16)

- Breaking: each operation takes its own query class (`Tillor.Queries`) typed from the spec; parameters with several shapes take a `Filter` (`Filter.In`, `Filter.NotIn`, `Filter.Range`, `Filter.Null`, implicit from strings, lists and numbers).
- Fix: deepObject query parameters (`metadata`, `{in, notIn}`, `{from, to}`, numeric ranges) were silently left out of the request. They are now sent in the bracket notation the API reads (`metadata[externalShiftId]=…`, `status[in][0]=…`), and a value a query string cannot carry throws instead of being dropped.
- Breaking: free-form JSON (`Metadata`, custom fields, `AdditionalData`) is a `JsonElement` instead of Kiota's `UntypedNode`.
- `BaseUrl` accepts `https://tillor.eu/api` or any base with a path.
- An operation the API answers with a redirect (a document's PDF or download) follows it and returns the file; credentials stay on the API host.

## 0.1.0

- First release, generated from the Tillor API spec.
