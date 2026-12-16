using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Kiota.Abstractions;
using Microsoft.Kiota.Abstractions.Serialization;
using Microsoft.Kiota.Http.HttpClientLibrary.Middleware.Options;

namespace Tillor;

/// <summary>Per-call settings, the optional last argument of every method.</summary>
public sealed record RequestOptions
{
    /// <summary>Timeout per attempt, overriding the client's.</summary>
    public TimeSpan? Timeout { get; init; }
    /// <summary>Retries for this call, overriding the client's.</summary>
    public int? MaxRetries { get; init; }
    /// <summary>
    /// Sent as <c>Idempotency-Key</c>; makes a POST or PATCH retryable. The Tillor API does not dedupe on this
    /// header today, so only pass it for calls that are safe to repeat.
    /// </summary>
    public string? IdempotencyKey { get; init; }
    /// <summary>Extra request headers.</summary>
    public IReadOnlyDictionary<string, string>? Headers { get; init; }
    /// <summary>Organization (id or slug) for this call, overriding the client's.</summary>
    public string? Organization { get; init; }
}

/// <summary>Describes one operation for the runtime; the generated resources pass it.</summary>
internal sealed record OperationMeta(string Key, string Method, bool OrgScoped, bool Idempotent, string[] Placeholders, string? OrganizationPlaceholder);

/// <summary>Where a page sits in its list.</summary>
public sealed record PaginationInfo(int? Page, int? Limit, int? Total, int? PageCount, bool? HasNextPage, bool? HasPreviousPage, int? NextPage, int? PreviousPage)
{
    /// <summary>Reads the pagination fields of any generated meta model.</summary>
    internal static PaginationInfo From(object? meta)
    {
        if (meta is null) return new PaginationInfo(null, null, null, null, null, null, null, null);
        var t = meta.GetType();
        int? Int(string name) => t.GetProperty(name)?.GetValue(meta) is { } v ? Convert.ToInt32(v, System.Globalization.CultureInfo.InvariantCulture) : null;
        bool? Bool(string name) => t.GetProperty(name)?.GetValue(meta) as bool?;
        return new PaginationInfo(Int("Page"), Int("Limit"), Int("Total"), Int("PageCount"), Bool("HasNextPage"), Bool("HasPreviousPage"), Int("NextPage"), Int("PreviousPage"));
    }
}

/// <summary>One page of a list. Enumerate it for its items; <see cref="NextPageAsync"/> loads the next one.</summary>
public sealed class Page<T> : IReadOnlyList<T>
{
    private readonly Func<int, CancellationToken, Task<Page<T>>> _load;

    internal Page(IReadOnlyList<T> items, PaginationInfo meta, Func<int, CancellationToken, Task<Page<T>>> load)
    {
        Items = items;
        Meta = meta;
        _load = load;
    }

    /// <summary>The items on this page.</summary>
    public IReadOnlyList<T> Items { get; }
    /// <summary>Page number, size, totals.</summary>
    public PaginationInfo Meta { get; }
    /// <summary>True when there is a next page.</summary>
    public bool HasNextPage => Meta.HasNextPage ?? (Meta.Page < Meta.PageCount);
    /// <summary>True when there is a previous page.</summary>
    public bool HasPreviousPage => Meta.HasPreviousPage ?? (Meta.Page > 1);

    /// <summary>The next page, or null on the last one.</summary>
    public async Task<Page<T>?> NextPageAsync(CancellationToken cancellationToken = default) =>
        HasNextPage ? await _load(Meta.NextPage ?? (Meta.Page ?? 1) + 1, cancellationToken).ConfigureAwait(false) : null;

    /// <summary>The previous page, or null on the first one.</summary>
    public async Task<Page<T>?> PreviousPageAsync(CancellationToken cancellationToken = default) =>
        HasPreviousPage ? await _load(Meta.PreviousPage ?? (Meta.Page ?? 2) - 1, cancellationToken).ConfigureAwait(false) : null;

    /// <inheritdoc />
    public int Count => Items.Count;
    /// <inheritdoc />
    public T this[int index] => Items[index];
    /// <inheritdoc />
    public IEnumerator<T> GetEnumerator() => Items.GetEnumerator();
    System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();
}

/// <summary>A file to upload.</summary>
public sealed record FileInput(Stream Content, string FileName, string ContentType = "application/octet-stream")
{
    /// <summary>A file from bytes.</summary>
    public FileInput(byte[] bytes, string fileName, string contentType = "application/octet-stream") : this(new MemoryStream(bytes), fileName, contentType) { }
}

/// <summary>Form fields of an upload. A <see cref="FileInput"/> is sent as a file; other values as text.</summary>
public sealed class MultipartInput : Dictionary<string, object?>
{
}

/// <summary>What a client instance shares with its resources: transport, organization, credentials.</summary>
internal sealed class ClientContext
{
    private readonly ConcurrentDictionary<string, object> _resources = new();

    public ClientContext(IRequestAdapter adapter, string? organizationId, TillorCredentials credentials)
    {
        Adapter = adapter;
        OrganizationId = organizationId;
        Credentials = credentials;
    }

    public IRequestAdapter Adapter { get; }
    public string? OrganizationId { get; }
    public TillorCredentials Credentials { get; }

    public T Resource<T>(string name, Func<ClientContext, T> create) where T : class =>
        (T)_resources.GetOrAdd(name, _ => create(this));

    public static MultipartBody Multipart(MultipartInput input)
    {
        var body = new MultipartBody();
        foreach (var (name, value) in input)
        {
            switch (value)
            {
                case null: break;
                case FileInput file: body.AddOrReplacePart(name, file.ContentType, file.Content, file.FileName); break;
                case byte[] bytes: body.AddOrReplacePart(name, "application/octet-stream", new MemoryStream(bytes), name); break;
                case Stream stream: body.AddOrReplacePart(name, "application/octet-stream", stream, name); break;
                case bool b: body.AddOrReplacePart(name, "text/plain", b ? "true" : "false"); break;
                case IFormattable f: body.AddOrReplacePart(name, "text/plain", f.ToString(null, System.Globalization.CultureInfo.InvariantCulture)); break;
                default: body.AddOrReplacePart(name, "text/plain", value.ToString() ?? string.Empty); break;
            }
        }
        return body;
    }

    private (Dictionary<string, object> PathParameters, Action<RequestConfiguration<TKiota>> Configure, string? Org) Prepare<TKiota>(
        OperationMeta meta, string[] pathValues, ITillorQuery? query, RequestOptions? request) where TKiota : class, new()
    {
        string? org = null;
        if (meta.OrgScoped)
        {
            org = request?.Organization ?? OrganizationId;
            if (string.IsNullOrEmpty(org))
                throw new TillorConfigurationException(
                    $"{meta.Key} needs an organization. Set TillorOptions.Organization, call tillor.Organization(\"<id or slug>\"), or pass RequestOptions.Organization.");
        }
        var pathParameters = new Dictionary<string, object> { ["baseurl"] = Adapter.BaseUrl! };
        if (meta.OrganizationPlaceholder is not null) pathParameters[meta.OrganizationPlaceholder] = org!;
        for (var i = 0; i < meta.Placeholders.Length; i++)
        {
            if (string.IsNullOrEmpty(pathValues[i])) throw new TillorConfigurationException($"{meta.Key}: path parameter {meta.Placeholders[i]} is empty");
            pathParameters[meta.Placeholders[i]] = pathValues[i];
        }
        var headers = new Dictionary<string, string>(request?.Headers ?? new Dictionary<string, string>(), StringComparer.OrdinalIgnoreCase);
        if (request?.IdempotencyKey is { } key) headers["Idempotency-Key"] = key;
        var option = new TillorRequestContext
        {
            Method = meta.Method,
            OrganizationId = org,
            Retryable = meta.Idempotent || headers.ContainsKey("Idempotency-Key"),
            Credentials = Credentials,
            Timeout = request?.Timeout,
            MaxRetries = request?.MaxRetries,
            Query = QueryString.Build(meta.Key, query),
        };
        void Configure(RequestConfiguration<TKiota> c)
        {
            foreach (var (k, v) in headers) c.Headers.Add(k, v);
            c.Options.Add(option);
        }
        return (pathParameters, Configure, org);
    }

    /// <summary>Sends a request the API answers with a redirect and returns the file at its Location (the handler follows it).</summary>
    public async Task<Stream> FileAsync(RequestInformation info, Dictionary<string, ParsableFactory<IParsable>> errorMapping, CancellationToken cancellationToken)
        => await Adapter.SendPrimitiveAsync<Stream>(info, errorMapping, cancellationToken).ConfigureAwait(false) ?? Stream.Null;

    /// <summary>
    /// Sends the request without following its redirect and returns the URL it points at (a page for a browser).
    /// An error status throws as usual; an answer without a redirect throws too.
    /// </summary>
    public async Task<string> LocationAsync(RequestInformation info, Dictionary<string, ParsableFactory<IParsable>> errorMapping, CancellationToken cancellationToken)
    {
        var headers = new HeadersInspectionHandlerOption { InspectResponseHeaders = true };
        info.AddRequestOptions(new IRequestOption[] { new RedirectHandlerOption { ShouldRedirect = _ => false }, headers });
        await Adapter.SendNoContentAsync(info, errorMapping, cancellationToken).ConfigureAwait(false);
        if (headers.ResponseHeaders.TryGetValue("Location", out var values) && values.FirstOrDefault(v => !string.IsNullOrEmpty(v)) is { } location)
            return new Uri(info.URI, location).ToString();
        throw new ApiException("The API answered without the redirect this operation returns.");
    }

    // TKiota is the generated builder's query type; it only types the request configuration (always empty: the
    // query string comes from the ITillorQuery). The `kiota` argument exists so the compiler can infer it.
    public async Task<TResult> SendAsync<TBuilder, TKiota, TResult>(
        OperationMeta meta, string[] pathValues,
        Func<IRequestAdapter, Dictionary<string, object>, TBuilder> build,
        Func<TBuilder, Action<RequestConfiguration<TKiota>>, CancellationToken, Task<TResult>> run,
        TKiota? kiota, ITillorQuery? query, RequestOptions? request, CancellationToken cancellationToken) where TKiota : class, new()
    {
        var (pathParameters, configure, org) = Prepare<TKiota>(meta, pathValues, query, request);
        try
        {
            return TillorJson.Normalize(await run(build(Adapter, pathParameters), configure, cancellationToken).ConfigureAwait(false));
        }
        catch (ApiException e)
        {
            throw TillorApiException.From(e, org);
        }
    }

    public async Task SendAsync<TBuilder, TKiota>(
        OperationMeta meta, string[] pathValues,
        Func<IRequestAdapter, Dictionary<string, object>, TBuilder> build,
        Func<TBuilder, Action<RequestConfiguration<TKiota>>, CancellationToken, Task> run,
        TKiota? kiota, ITillorQuery? query, RequestOptions? request, CancellationToken cancellationToken) where TKiota : class, new()
    {
        var (pathParameters, configure, org) = Prepare<TKiota>(meta, pathValues, query, request);
        try
        {
            await run(build(Adapter, pathParameters), configure, cancellationToken).ConfigureAwait(false);
        }
        catch (ApiException e)
        {
            throw TillorApiException.From(e, org);
        }
    }

    public Task<Page<TItem>> PageAsync<TBuilder, TKiota, TQuery, TResponse, TItem>(
        OperationMeta meta, string[] pathValues,
        Func<IRequestAdapter, Dictionary<string, object>, TBuilder> build,
        Func<TBuilder, Action<RequestConfiguration<TKiota>>, CancellationToken, Task<TResponse?>> run,
        Func<TResponse, List<TItem>?> items, Func<TResponse, object?> pageMeta,
        TQuery? query, RequestOptions? request, CancellationToken cancellationToken)
        where TKiota : class, new() where TQuery : class, ITillorQuery, new() where TResponse : class
    {
        async Task<Page<TItem>> Load(int? page, CancellationToken ct)
        {
            var q = page is null ? query : QueryWithPage(query, page.Value);
            var response = await SendAsync(meta, pathValues, build, run, (TKiota?)null, q, request, ct).ConfigureAwait(false);
            return new Page<TItem>(response is null ? Array.Empty<TItem>() : (IReadOnlyList<TItem>?)items(response) ?? Array.Empty<TItem>(),
                PaginationInfo.From(response is null ? null : pageMeta(response)), (p, c) => Load(p, c));
        }
        return Load(null, cancellationToken);
    }

    public async IAsyncEnumerable<TItem> IterateAsync<TBuilder, TKiota, TQuery, TResponse, TItem>(
        OperationMeta meta, string[] pathValues,
        Func<IRequestAdapter, Dictionary<string, object>, TBuilder> build,
        Func<TBuilder, Action<RequestConfiguration<TKiota>>, CancellationToken, Task<TResponse?>> run,
        Func<TResponse, List<TItem>?> items, Func<TResponse, object?> pageMeta,
        TQuery? query, RequestOptions? request, [EnumeratorCancellation] CancellationToken cancellationToken)
        where TKiota : class, new() where TQuery : class, ITillorQuery, new() where TResponse : class
    {
        var page = await PageAsync<TBuilder, TKiota, TQuery, TResponse, TItem>(meta, pathValues, build, run, items, pageMeta, query, request, cancellationToken).ConfigureAwait(false);
        while (page is not null)
        {
            foreach (var item in page.Items) yield return item;
            page = await page.NextPageAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>Copies the caller's query object (never mutated) and sets its Page property.</summary>
    private static TQuery QueryWithPage<TQuery>(TQuery? query, int page) where TQuery : class, new()
    {
        var copy = new TQuery();
        foreach (var p in typeof(TQuery).GetProperties())
        {
            if (!p.CanRead || !p.CanWrite) continue;
            if (p.Name == "Page")
            {
                var type = Nullable.GetUnderlyingType(p.PropertyType) ?? p.PropertyType;
                p.SetValue(copy, Convert.ChangeType(page, type, System.Globalization.CultureInfo.InvariantCulture));
            }
            else if (query is not null) p.SetValue(copy, p.GetValue(query));
        }
        return copy;
    }
}
