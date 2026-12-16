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

`BaseUrl` is the API root, the part of the URL before `/orgs/...`. It defaults to
`https://api.tillor.eu`; `https://tillor.eu/api` works too. For any other host (staging, a local
server, a proxy) pass the whole root including its path, e.g. `BaseUrl = new Uri("https://tillor.test/api")`: the SDK adds nothing to it, so
`https://tillor.test` calls `https://tillor.test/orgs/...`. The one shortcut is the bare
`https://tillor.eu`, which gets the `/api` the site serves the API under. A trailing slash is ignored;
a query or fragment is refused.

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

## Filters

Every list method takes a query object generated from the spec. Plain parameters are typed
(`int?`, `bool?`, `DateTimeOffset?`, the generated enums); filters that accept several shapes are a
`Filter`, which a string, a number, a boolean, a date or an array converts to:

```csharp
var groups = await tillor.PaymentGroups.PageAsync(new()
{
    Metadata = new Dictionary<string, object?> { ["externalShiftId"] = "shift-7" }, // metadata[externalShiftId]=shift-7
    Status = Filter.In("OPEN", "ASSIGNED"),                                          // status[in][0]=OPEN&status[in][1]=ASSIGNED
    CreatedAt = Filter.Range(from: DateTimeOffset.UtcNow.AddDays(-7)),               // createdAt[from]=…
    InvoiceId = Filter.Null,                                                         // invoiceId=null (no invoice)
    Name = Filter.Contains("shift", caseInsensitive: true),
});
var some = await tillor.Customers.PageAsync(new() { Status = new[] { "ACTIVE", "LEAD" } });
```

`Filter.NotIn`, `Filter.StartsWith`, `Filter.EndsWith` and `Filter.Between(min, max)` cover the
other shapes; `Filter.Of(...)` takes any tree of dictionaries and lists. The XML docs of each query
property list the shapes the API accepts. Objects are sent in bracket notation (`a[b]=c`), as the
API reads them. A value the query string cannot carry (an empty filter list, a key with `[` or `]`,
NaN) throws `TillorConfigurationException` instead of being left out. An empty `Include` or `Fields`
list is left out, since it only asks for nothing extra; an empty filter list throws, because leaving
a filter out would widen the result.

## Free-form JSON

Fields without a fixed shape (`metadata`, settings, translations) are `System.Text.Json.JsonElement?`:

```csharp
var group = await tillor.PaymentGroups.GetAsync("pg_1");
var shift = group.Metadata?.GetProperty("externalShiftId").GetString();

await tillor.PaymentGroups.CreateAsync(new() { Name = "Shift 7", Metadata = JsonSerializer.SerializeToElement(new { externalShiftId = "shift-7" }) });
```

Fields the spec does not declare land in the model's `AdditionalData`, also as `JsonElement`s.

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

An operation the API answers with a redirect (a document's PDF or download) follows it and returns
the file: `await using var pdf = await tillor.Documents.GetPdfAsync(documentId); // Stream`. Credentials go only to the API's own host, never to the host a
redirect points at (signed download URLs). An operation whose redirect leads to a page meant for a browser (marked `x-tillor-sdk.redirect: "location"` in the spec) is not followed: it returns the URL the redirect points at, as a string.

The SDK follows redirects itself, so it turns `AllowAutoRedirect` off on the `SocketsHttpHandler` or
`HttpClientHandler` you pass as `HttpMessageHandler`; any other handler must not follow redirects
either, or credentials could reach the redirect's host.

## How this SDK is made

Everything under `src/Tillor/Generated/` and `src/Tillor/Resources.g.cs` is generated; do not edit it by hand.

- `codegen/` holds the generator setup, identical in all four Tillor SDK repos: the pinned
  [Kiota](https://github.com/microsoft/kiota) version (1.39.0, checked by SHA-256), the spec
  check and the facade emitter for each language.
- `openapi/openapi.json` is the spec the code was generated from.
- `node codegen/generate.mjs --lang csharp` regenerates from https://tillor.eu/api/openapi.json
  (`--spec <file>` for a local copy). Node.js 20 or newer. The run stops with a list when the spec
  has a shape the generator cannot handle; that is fixed in the spec, never patched here.
- `.forgejo/workflows/sync.yml` keeps the SDK in step with the API on its own (see Releasing).

## Releasing

Releases are automatic; nobody tags by hand. `.forgejo/workflows/sync.yml` runs every hour (and on
demand) and compares https://tillor.eu/api/openapi.json with `openapi/openapi.json`. When the spec
changed it:

1. regenerates the code with the pinned Kiota (`node codegen/sync.mjs apply --lang csharp`);
2. bumps the version: while the SDK is 0.x, minor when [oasdiff](https://github.com/oasdiff/oasdiff)
   finds a breaking change and patch otherwise (`node codegen/version.mjs --lang csharp` prints it);
3. adds an entry to `CHANGELOG.md`;
4. builds and runs the tests, then commits `sync with API spec <hash>`, tags `vX.Y.Z` and pushes both;
5. packs and pushes the package `Tillor` (with symbols) to nuget.org. nuget.org keys last at most 30 days; an expired key fails the job with "NUGET_API_KEY expired/invalid", and the next run publishes the tag again once the secret is renewed.

A failing build or test leaves no commit and no tag. One sync runs at a time. A finished release gets
a Forgejo release on its tag; a tag without one (a publish that failed halfway) is published again
on the next run. A version in the repo that has no tag yet (the first release) is tagged and
published the same way. A change to the SDK's own code without a spec change does not release by
itself.

| Secret | What |
|---|---|
| `NUGET_API_KEY` | nuget.org API key with push rights for the package `Tillor` |

A secret that is missing or rejected fails the job in its first steps, before anything is committed, tagged or published.
