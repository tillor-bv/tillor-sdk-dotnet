using System;
using System.Net.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Kiota.Abstractions.Authentication;
using Microsoft.Kiota.Bundle;
using Microsoft.Kiota.Http.HttpClientLibrary;
using Microsoft.Kiota.Http.HttpClientLibrary.Middleware;

namespace Tillor;

/// <summary>Settings of a <see cref="TillorClient"/>.</summary>
public sealed record TillorOptions
{
    /// <summary>An API key, sent as <c>x-api-key</c>.</summary>
    public string? ApiKey { get; init; }
    /// <summary>A fixed OAuth access token, sent as <c>Authorization: Bearer</c>.</summary>
    public string? AccessToken { get; init; }
    /// <summary>A callback that returns the access token for an organization.</summary>
    public CredentialProvider? Credentials { get; init; }
    /// <summary>Default organization for organization calls: its id or its slug.</summary>
    public string? Organization { get; init; }
    /// <summary>Default https://api.tillor.eu.</summary>
    public Uri BaseUrl { get; init; } = new("https://api.tillor.eu");
    /// <summary>Timeout per attempt. Default 30 s.</summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(30);
    /// <summary>Retries for 429, 5xx and network errors on idempotent calls.</summary>
    public TillorRetryOptions Retry { get; init; } = new();
    /// <summary>Observe requests, responses and retries (each event carries the organization).</summary>
    public TillorHooks Hooks { get; init; } = new();
    /// <summary>Your app's name and version, appended to the User-Agent, e.g. <c>my-app/1.2.0</c>.</summary>
    public string? AppInfo { get; init; }
    /// <summary>
    /// The innermost handler (a proxy, a test double). Default a <see cref="SocketsHttpHandler"/> that recycles
    /// connections every 5 minutes, so one long-lived client follows DNS changes. The SDK follows redirects itself
    /// (credentials go only to the API host), so it turns <c>AllowAutoRedirect</c> off on a
    /// <see cref="SocketsHttpHandler"/> or <see cref="HttpClientHandler"/>; any other handler must not follow
    /// redirects either.
    /// </summary>
    public HttpMessageHandler? HttpMessageHandler { get; init; }
}

/// <summary>
/// The Tillor API client. Build it once and share it (it is thread-safe): <see cref="Organization"/> returns a light,
/// immutable copy bound to another organization that reuses the same connections and settings.
/// </summary>
public sealed partial class TillorClient
{
    private readonly ClientContext _ctx;

    /// <summary>Creates a client.</summary>
    public TillorClient(TillorOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        var credentials = new TillorCredentials { ApiKey = options.ApiKey, AccessToken = options.AccessToken, Provider = options.Credentials };
        if (credentials.IsEmpty) throw new TillorConfigurationException("Set ApiKey, AccessToken or Credentials on TillorOptions.");
        var version = typeof(TillorClient).Assembly.GetName().Version?.ToString(3) ?? "0.0.0";
        var userAgent = $"tillor-sdk-dotnet/{version} dotnet/{Environment.Version}{(options.AppInfo is null ? "" : " " + options.AppInfo)}";
        var inner = options.HttpMessageHandler ?? new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(5) };
        DisableAutoRedirect(inner);
        var pipeline = KiotaClientFactory.ChainHandlersCollectionAndGetFirstLink(
            inner,
            new ParametersNameDecodingHandler(),
            new HeadersInspectionHandler(),
            new RedirectHandler(),
            new TillorHandler(options.Retry, options.Timeout, userAgent, options.Hooks, options.BaseUrl))!;
        // Timeouts are per attempt in TillorHandler; the HttpClient's own timeout must not cut retries short.
        var http = new HttpClient(pipeline) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
        var adapter = new DefaultRequestAdapter(new AnonymousAuthenticationProvider(), httpClient: http)
        {
            BaseUrl = NormalizeBaseUrl(options.BaseUrl),
        };
        _ctx = new ClientContext(adapter, options.Organization, credentials);
    }

    private TillorClient(ClientContext ctx) => _ctx = ctx;

    internal ClientContext Context => _ctx;

    // The API root as given, without a trailing slash; only the bare tillor.eu site gets the /api it serves the API under.
    internal static string NormalizeBaseUrl(Uri baseUrl)
    {
        if (!baseUrl.IsAbsoluteUri || (baseUrl.Scheme != Uri.UriSchemeHttps && baseUrl.Scheme != Uri.UriSchemeHttp))
            throw new TillorConfigurationException($"BaseUrl must be an absolute http(s) URL, like https://api.tillor.eu; got {baseUrl}");
        if (baseUrl.Query.Length > 0 || baseUrl.Fragment.Length > 0)
            throw new TillorConfigurationException($"BaseUrl must not have a query or fragment; got {baseUrl}");
        var path = baseUrl.AbsolutePath.TrimEnd('/');
        if (path.Length == 0 && (baseUrl.Host == "tillor.eu" || baseUrl.Host == "www.tillor.eu")) path = "/api";
        return baseUrl.GetLeftPart(UriPartial.Authority) + path;
    }

    // A handler that follows redirects itself skips the RedirectHandler, which keeps credentials on the API host.
    private static void DisableAutoRedirect(HttpMessageHandler handler)
    {
        try
        {
            if (handler is SocketsHttpHandler sockets && sockets.AllowAutoRedirect) sockets.AllowAutoRedirect = false;
            else if (handler is HttpClientHandler client && client.AllowAutoRedirect) client.AllowAutoRedirect = false;
        }
        catch (InvalidOperationException)
        {
            throw new TillorConfigurationException("HttpMessageHandler is already in use with AllowAutoRedirect on; set AllowAutoRedirect = false so the SDK can keep credentials on the API host.");
        }
    }

    /// <summary>The organization this client calls by default, if any.</summary>
    public string? OrganizationId => _ctx.OrganizationId;

    /// <summary>
    /// A client bound to <paramref name="organization"/> (id or slug). It shares this client's connections, retries,
    /// timeouts and hooks; pass credentials to call as that tenant. Never changes this client.
    /// </summary>
    public TillorClient Organization(string organization, TillorCredentials? credentials = null)
    {
        if (string.IsNullOrEmpty(organization)) throw new TillorConfigurationException("Organization(id) needs an id or slug.");
        return new TillorClient(new ClientContext(_ctx.Adapter, organization, credentials is { IsEmpty: false } ? credentials : _ctx.Credentials));
    }
}

/// <summary>Registers <see cref="TillorClient"/> in a service collection.</summary>
public static class TillorServiceCollectionExtensions
{
    /// <summary>
    /// Adds one shared <see cref="TillorClient"/>. Per request, take a tenant's client with
    /// <c>tillor.Organization(tenantId, credentials)</c>; it costs no connection and no request.
    /// </summary>
    public static IServiceCollection AddTillor(this IServiceCollection services, Func<IServiceProvider, TillorOptions> options)
    {
        services.AddSingleton(sp => new TillorClient(options(sp)));
        return services;
    }

    /// <summary>Adds one shared <see cref="TillorClient"/> with fixed options.</summary>
    public static IServiceCollection AddTillor(this IServiceCollection services, TillorOptions options) => services.AddTillor(_ => options);
}
