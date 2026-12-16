using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Kiota.Abstractions;
using Microsoft.Kiota.Http.HttpClientLibrary.Extensions;
#pragma warning disable CA2000

namespace Tillor;

/// <summary>A bearer token and the moment it expires (null: until the API answers 401).</summary>
public sealed record AccessToken(string Token, DateTimeOffset? ExpiresAt = null)
{
    /// <summary>A token without a known expiry.</summary>
    public static implicit operator AccessToken(string token) => new(token);
}

/// <summary>
/// Returns the access token for an organization. Called per request; the SDK caches the result until
/// <see cref="AccessToken.ExpiresAt"/>, and calls it again with <c>forceRefresh</c> when the API answers 401.
/// </summary>
public delegate ValueTask<AccessToken> CredentialProvider(string? organizationId, bool forceRefresh, CancellationToken cancellationToken);

/// <summary>How to authenticate: one of an API key, a fixed access token or a credential provider.</summary>
public sealed record TillorCredentials
{
    /// <summary>An API key, sent as <c>x-api-key</c>.</summary>
    public string? ApiKey { get; init; }
    /// <summary>A fixed OAuth access token, sent as <c>Authorization: Bearer</c>.</summary>
    public string? AccessToken { get; init; }
    /// <summary>A callback that returns the access token for an organization.</summary>
    public CredentialProvider? Provider { get; init; }

    internal bool IsEmpty => ApiKey is null && AccessToken is null && Provider is null;
}

/// <summary>One request, as the hooks see it.</summary>
public sealed record TillorRequestEvent(string Method, Uri Url, string? OrganizationId, int Attempt);
/// <summary>One response, as the hooks see it.</summary>
public sealed record TillorResponseEvent(string Method, Uri Url, string? OrganizationId, int Attempt, int Status, TimeSpan Duration);
/// <summary>A retry about to happen.</summary>
public sealed record TillorRetryEvent(string Method, Uri Url, string? OrganizationId, int Attempt, TimeSpan Delay, string Reason);

/// <summary>Observe every request; a hook that throws does not break the request.</summary>
public sealed class TillorHooks
{
    /// <summary>Before each attempt.</summary>
    public Action<TillorRequestEvent>? OnRequest { get; init; }
    /// <summary>After each response.</summary>
    public Action<TillorResponseEvent>? OnResponse { get; init; }
    /// <summary>Before waiting for a retry.</summary>
    public Action<TillorRetryEvent>? OnRetry { get; init; }
}

/// <summary>Retry policy for 429, 5xx and network errors on idempotent calls.</summary>
public sealed record TillorRetryOptions
{
    /// <summary>Retries after the first try. Default 3; 0 turns retries off.</summary>
    public int MaxRetries { get; init; } = 3;
    /// <summary>First backoff delay; it doubles per retry, with full jitter.</summary>
    public TimeSpan BaseDelay { get; init; } = TimeSpan.FromMilliseconds(500);
    /// <summary>Upper bound for one backoff delay.</summary>
    public TimeSpan MaxDelay { get; init; } = TimeSpan.FromSeconds(30);
    /// <summary>A Retry-After longer than this fails at once instead of waiting.</summary>
    public TimeSpan MaxRetryAfter { get; init; } = TimeSpan.FromSeconds(60);
}

/// <summary>Per-call context the facade hands to the transport as a Kiota request option.</summary>
internal sealed class TillorRequestContext : IRequestOption
{
    public required string Method { get; init; }
    public required string? OrganizationId { get; init; }
    public required bool Retryable { get; init; }
    public required TillorCredentials Credentials { get; init; }
    public TimeSpan? Timeout { get; init; }
    public int? MaxRetries { get; init; }
    /// <summary>The serialized query string (without '?'); Kiota gets no query parameters of its own.</summary>
    public string? Query { get; init; }
}

/// <summary>Caches provider tokens per provider and organization, and shares one refresh between callers.</summary>
internal sealed class TokenCache
{
    private readonly ConditionalWeakTable<CredentialProvider, ConcurrentDictionary<string, Lazy<Task<AccessToken>>>> _entries = new();

    public async Task<string> GetAsync(CredentialProvider provider, string? organizationId, bool forceRefresh, CancellationToken ct)
    {
        var perOrg = _entries.GetValue(provider, _ => new ConcurrentDictionary<string, Lazy<Task<AccessToken>>>());
        var key = organizationId ?? string.Empty;
        if (!forceRefresh && perOrg.TryGetValue(key, out var cached))
        {
            try
            {
                var entry = await cached.Value.ConfigureAwait(false);
                if (entry.ExpiresAt is null || entry.ExpiresAt.Value - TimeSpan.FromSeconds(30) > DateTimeOffset.UtcNow) return entry.Token;
            }
            catch
            {
                // A failed fetch is retried below.
            }
        }
        var refresh = forceRefresh || perOrg.ContainsKey(key);
        var fresh = new Lazy<Task<AccessToken>>(() => provider(organizationId, refresh, ct).AsTask());
        perOrg[key] = fresh;
        try
        {
            return (await fresh.Value.ConfigureAwait(false)).Token;
        }
        catch
        {
            perOrg.TryRemove(new KeyValuePair<string, Lazy<Task<AccessToken>>>(key, fresh));
            throw;
        }
    }
}

/// <summary>
/// Auth, User-Agent, timeouts, retries with backoff and hooks, as one handler in the HttpClient pipeline.
/// Holds no per-tenant state except the token cache, so one tenant's 429 never delays another.
/// </summary>
internal sealed class TillorHandler : DelegatingHandler
{
    private static readonly HashSet<int> RetryStatus = new() { 429, 500, 502, 503, 504 };
    private readonly TokenCache _tokens = new();
    private readonly TillorRetryOptions _retry;
    private readonly TimeSpan _timeout;
    private readonly string _userAgent;
    private readonly TillorHooks _hooks;
    private readonly Uri _apiBase;

    public TillorHandler(TillorRetryOptions retry, TimeSpan timeout, string userAgent, TillorHooks hooks, Uri apiBase)
    {
        _apiBase = apiBase;
        _retry = retry;
        _timeout = timeout;
        _userAgent = userAgent;
        _hooks = hooks;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var ctx = request.GetRequestOption<TillorRequestContext>();
        var method = request.Method.Method;
        // RedirectHandler sends every hop through here: only the API's own origin gets credentials.
        var trusted = Uri.Compare(request.RequestUri!, _apiBase, UriComponents.SchemeAndServer, UriFormat.Unescaped, StringComparison.OrdinalIgnoreCase) == 0;
        if (trusted && ctx?.Query is { Length: > 0 } query && string.IsNullOrEmpty(request.RequestUri!.Query))
            request.RequestUri = new Uri(request.RequestUri.GetLeftPart(UriPartial.Path) + "?" + query);
        var url = request.RequestUri!;
        var org = ctx?.OrganizationId;
        var maxRetries = ctx is { Retryable: true } ? ctx.MaxRetries ?? _retry.MaxRetries : 0;
        var timeout = ctx?.Timeout ?? _timeout;
        var refreshed = false;

        for (var attempt = 0; ; attempt++)
        {
            using var message = attempt == 0 && !refreshed ? null : await CloneAsync(request, cancellationToken).ConfigureAwait(false);
            var current = message ?? request;
            current.Headers.UserAgent.Clear();
            current.Headers.TryAddWithoutValidation("User-Agent", _userAgent);
            if (ctx is not null && trusted) await AuthenticateAsync(current, ctx, refreshed, cancellationToken).ConfigureAwait(false);
            else if (!trusted)
            {
                current.Headers.Remove("x-api-key");
                current.Headers.Authorization = null;
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(timeout);
            Safely(() => _hooks.OnRequest?.Invoke(new TillorRequestEvent(method, url, org, attempt)));
            var started = DateTimeOffset.UtcNow;
            HttpResponseMessage response;
            try
            {
                response = await base.SendAsync(current, timeoutCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is HttpRequestException || (ex is OperationCanceledException && !cancellationToken.IsCancellationRequested))
            {
                var timedOut = ex is OperationCanceledException;
                if (attempt < maxRetries)
                {
                    var delay = Backoff(attempt);
                    Safely(() => _hooks.OnRetry?.Invoke(new TillorRetryEvent(method, url, org, attempt, delay, timedOut ? "timeout" : "network error")));
                    await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                    continue;
                }
                throw new TillorConnectionException(
                    timedOut ? $"{method} {url}: timed out after {timeout.TotalMilliseconds} ms" : $"{method} {url}: {ex.Message}", ex, org, timedOut);
            }
            var status = (int)response.StatusCode;
            Safely(() => _hooks.OnResponse?.Invoke(new TillorResponseEvent(method, url, org, attempt, status, DateTimeOffset.UtcNow - started)));

            if (response.StatusCode == HttpStatusCode.Unauthorized && trusted && ctx is { Credentials.Provider: not null, Credentials.AccessToken: null } && !refreshed)
            {
                refreshed = true;
                response.Dispose();
                attempt--;
                continue;
            }
            if (RetryStatus.Contains(status) && attempt < maxRetries)
            {
                var retryAfter = response.Headers.RetryAfter is { } ra
                    ? ra.Delta ?? (ra.Date is { } d ? (d - DateTimeOffset.UtcNow is var w && w > TimeSpan.Zero ? w : TimeSpan.Zero) : null)
                    : null;
                if (retryAfter is not null && retryAfter > _retry.MaxRetryAfter) return response;
                var delay = retryAfter ?? Backoff(attempt);
                Safely(() => _hooks.OnRetry?.Invoke(new TillorRetryEvent(method, url, org, attempt, delay, $"HTTP {status}")));
                response.Dispose();
                await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                continue;
            }
            return response;
        }
    }

    /// <summary>An HttpRequestMessage can be sent once; a retry sends a copy with the body buffered.</summary>
    private static async Task<HttpRequestMessage> CloneAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var clone = new HttpRequestMessage(request.Method, request.RequestUri) { Version = request.Version, VersionPolicy = request.VersionPolicy };
        foreach (var header in request.Headers) clone.Headers.TryAddWithoutValidation(header.Key, header.Value);
        foreach (var option in request.Options) ((IDictionary<string, object?>)clone.Options)[option.Key] = option.Value;
        if (request.Content is not null)
        {
            var bytes = await request.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
            clone.Content = new ByteArrayContent(bytes);
            foreach (var header in request.Content.Headers) clone.Content.Headers.TryAddWithoutValidation(header.Key, header.Value);
        }
        return clone;
    }

    private TimeSpan Backoff(int attempt)
    {
        var cap = Math.Min(_retry.MaxDelay.TotalMilliseconds, _retry.BaseDelay.TotalMilliseconds * Math.Pow(2, attempt));
        return TimeSpan.FromMilliseconds(Random.Shared.NextDouble() * cap);
    }

    private async Task AuthenticateAsync(HttpRequestMessage request, TillorRequestContext ctx, bool forceRefresh, CancellationToken ct)
    {
        request.Headers.Remove("x-api-key");
        request.Headers.Authorization = null;
        var c = ctx.Credentials;
        if (c.AccessToken is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", c.AccessToken);
        else if (c.Provider is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await _tokens.GetAsync(c.Provider, ctx.OrganizationId, forceRefresh, ct).ConfigureAwait(false));
        else if (c.ApiKey is not null) request.Headers.TryAddWithoutValidation("x-api-key", c.ApiKey);
    }

    private static void Safely(Action action)
    {
        try { action(); } catch { /* A failing hook must not fail the request. */ }
    }
}
