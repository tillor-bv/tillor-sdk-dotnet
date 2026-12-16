# Tillor SDK for .NET

The official client for the [Tillor API](https://docs.tillor.eu/ontwikkelaars), generated from
the public OpenAPI spec. Typed requests and responses, one exception type, auto-pagination,
retries and per-organization clients.

## Install

```bash
dotnet add package Tillor
```

.NET 8 or newer.

## Quick start

```csharp
using Tillor;

var tillor = new TillorClient(new TillorOptions { ApiKey = Environment.GetEnvironmentVariable("TILLOR_API_KEY"), Organization = "camping-de-wilg" });
var page = await tillor.Customers.PageAsync(new() { Search = "Peeters", Limit = 25 });
```

`Organization` takes the organization's id or its slug.

With dependency injection, `services.AddTillor(options)` registers one shared `TillorClient`.

## Organizations and credentials

Every organization-scoped call needs an organization: set a default on the client, or make a
scoped client. A call without one throws `TillorConfigurationException` before any request is sent.

```csharp
var wilg = tillor.Organization("camping-de-wilg");
var invoice = await wilg.Invoices.GetAsync("inv_123");
```

Scoped clients are immutable and share one connection pool. For an integration that acts for
many organizations with OAuth, give each its own token, or a callback the SDK calls per
organization (cached until it expires, called again once on a 401):

```csharp
var tenant = tillor.Organization(orgId, new TillorCredentials { AccessToken = tokenFor(orgId) });

var platform = new TillorClient(new TillorOptions
{
    Credentials = async (organizationId, forceRefresh, ct) => await tokens.GetAsync(organizationId, forceRefresh, ct),
});
```

## Pagination

```csharp
var first = await tillor.Customers.PageAsync(new() { Status = "ACTIVE" });
var second = await first.NextPageAsync();       // null on the last page

await foreach (var customer in tillor.Customers.IterateAsync(new() { Status = "ACTIVE" }))
    Console.WriteLine(customer.Id);
```

## Errors

```csharp
try
{
    await tillor.PaymentGroups.DeleteAsync("pg_1");
}
catch (TillorApiException e)
{
    Console.WriteLine($"{e.StatusCode} {e.DomainCode} {e.Title} {e.TraceId} {e.OrganizationId}");
}
```

`DomainCode` names the specific error and stays stable across messages; `Field` and `Issues`
describe a validation error; `TraceId` is what Tillor support asks for. Network failures and
timeouts throw `TillorConnectionException` (`TimedOut`), setup mistakes
`TillorConfigurationException`. Every call takes a `CancellationToken`.

## Retries, timeouts and hooks

GET, HEAD, PUT and DELETE are retried on 429, 500, 502, 503, 504 and network errors, with
exponential backoff and full jitter; `Retry-After` is honoured up to 60 s. Defaults: 3 retries,
30 s per attempt. Set them with `TillorOptions.Retry`, `Timeout` and `Hooks`, or per call:

```csharp
await tillor.Payments.CreateAsync(body, new RequestOptions { IdempotencyKey = Guid.NewGuid().ToString() });
```

> The Tillor API does not deduplicate on `Idempotency-Key` yet. Passing one makes the SDK retry a POST or PATCH, so a request that reached the server before the connection dropped can run twice. Only pass it where a duplicate is harmless.

Credentials go only to the API's own host, never to the host a redirect points at (signed
download URLs).

## How this SDK is made

Everything under `src/Tillor/Generated/` and `src/Tillor/Resources.g.cs` is generated; do not edit it by hand.

- `codegen/` holds the generator setup, identical in all four Tillor SDK repos: the pinned
  [Kiota](https://github.com/microsoft/kiota) version (1.39.0, checked by SHA-256), the spec
  check and the facade emitter for each language.
- `openapi/openapi.json` is the spec the code was generated from.
- `node codegen/generate.mjs --lang csharp` regenerates from https://tillor.eu/api/openapi.json
  (`--spec <file>` for a local copy). Node.js 20 or newer. The run stops with a list when the spec
  has a shape the generator cannot handle; that is fixed in the spec, never patched here.
- The nightly workflow `.forgejo/workflows/regen.yml` does the same, and when the SDK changed it
  bumps the minor version, builds, runs the smoke tests and opens a pull request from
  `regen/openapi`.

## Releasing

Releases are manual: push a tag `vX.Y.Z` on Forgejo that matches the version in the repo
(`node codegen/version.mjs --lang csharp` prints it). `.forgejo/workflows/release.yml` then
tests, packs and pushes the package `Tillor` (with symbols) to nuget.org.

| Secret | What |
|---|---|
| `NUGET_API_KEY` | nuget.org API key with push rights for the package `Tillor` |

The workflow fails with the name of the missing secret when one is not set.
