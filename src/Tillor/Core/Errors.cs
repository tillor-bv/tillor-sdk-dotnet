using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Microsoft.Kiota.Abstractions;
using Microsoft.Kiota.Abstractions.Serialization;

namespace Tillor;

/// <summary>Base class of every exception the SDK throws.</summary>
public class TillorException : Exception
{
    /// <summary>Creates the exception.</summary>
    public TillorException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>The SDK is used in a way it cannot serve, for example an organization call without an organization.</summary>
public sealed class TillorConfigurationException : TillorException
{
    /// <summary>Creates the exception.</summary>
    public TillorConfigurationException(string message) : base(message) { }
}

/// <summary>The request never got an HTTP response: DNS, connection, TLS or timeout.</summary>
public sealed class TillorConnectionException : TillorException
{
    /// <summary>The organization the request was for, when it was scoped to one.</summary>
    public string? OrganizationId { get; }

    /// <summary>True when the request timed out (after all retries).</summary>
    public bool TimedOut { get; }

    /// <summary>Creates the exception.</summary>
    public TillorConnectionException(string message, Exception? inner, string? organizationId, bool timedOut) : base(message, inner)
    {
        OrganizationId = organizationId;
        TimedOut = timedOut;
    }
}

/// <summary>
/// The API answered with an error status. Match on <see cref="DomainCode"/> for a specific error and on
/// <see cref="StatusCode"/> for a class of errors; quote <see cref="TraceId"/> when you contact Tillor support.
/// </summary>
public sealed class TillorApiException : TillorException
{
    /// <summary>HTTP status, e.g. 404.</summary>
    public int StatusCode { get; }
    /// <summary>Error code that follows the status, e.g. <c>NOT_FOUND</c>.</summary>
    public string? Code { get; }
    /// <summary>Human-readable message from the API.</summary>
    public string Title { get; }
    /// <summary>The specific error, stable across messages (4xx only).</summary>
    public string? DomainCode { get; }
    /// <summary>What was wrong with the input (400 only), as plain values.</summary>
    public object? Issues { get; }
    /// <summary>The first field the API complained about, when <see cref="Issues"/> names one.</summary>
    public string? Field { get; }
    /// <summary>Trace id to quote to Tillor support.</summary>
    public string? TraceId { get; }
    /// <summary>Span id of the failing request.</summary>
    public string? SpanId { get; }
    /// <summary>The organization the request was for, when it was scoped to one.</summary>
    public string? OrganizationId { get; }
    /// <summary>How long the API asked to wait (429 / 503).</summary>
    public TimeSpan? RetryAfter { get; }
    /// <summary>The <c>data</c> object of the error body as plain values, including error-specific fields.</summary>
    public IReadOnlyDictionary<string, object?> ErrorData { get; }
    /// <summary>Response headers.</summary>
    public IReadOnlyDictionary<string, IEnumerable<string>> Headers { get; }

    internal TillorApiException(int statusCode, string? code, string title, IReadOnlyDictionary<string, object?> data, string? organizationId, IReadOnlyDictionary<string, IEnumerable<string>> headers, Exception? inner)
        : base($"{statusCode} {(data.TryGetValue("domainCode", out var dc) && dc is string d ? d : code)}: {title}", inner)
    {
        StatusCode = statusCode;
        Code = code;
        Title = title;
        ErrorData = data;
        DomainCode = data.TryGetValue("domainCode", out var v1) ? v1 as string : null;
        TraceId = data.TryGetValue("traceId", out var v2) ? v2 as string : null;
        SpanId = data.TryGetValue("spanId", out var v3) ? v3 as string : null;
        Issues = data.TryGetValue("issues", out var v4) ? v4 : null;
        Field = FirstField(Issues);
        OrganizationId = organizationId;
        Headers = headers;
        var retryAfter = headers.FirstOrDefault(h => string.Equals(h.Key, "Retry-After", StringComparison.OrdinalIgnoreCase)).Value?.FirstOrDefault();
        RetryAfter = RetryAfterParser.Parse(retryAfter);
    }

    private static string? FirstField(object? issues)
    {
        if (issues is IList<object?> list && list.Count > 0 && list[0] is IDictionary<string, object?> first
            && first.TryGetValue("path", out var path) && path is IList<object?> parts && parts.Count > 0)
            return string.Join(".", parts.Select(p => Convert.ToString(p, CultureInfo.InvariantCulture)));
        return null;
    }

    internal static Exception From(Exception error, string? organizationId)
    {
        if (error is not ApiException api) return error;
        var headers = api.ResponseHeaders.ToDictionary(h => h.Key, h => h.Value, StringComparer.OrdinalIgnoreCase);
        if (api is Generated.Models.TillorError te)
        {
            var data = new Dictionary<string, object?>();
            if (te.DataEscaped is { } d)
            {
                foreach (var (k, v) in d.AdditionalData) data[k] = Plain(v);
                if (d.DomainCode is not null) data["domainCode"] = d.DomainCode;
                if (d.TraceId is not null) data["traceId"] = d.TraceId;
                if (d.SpanId is not null) data["spanId"] = d.SpanId;
                if (d.Issues is not null) data["issues"] = Plain(d.Issues);
            }
            return new TillorApiException(api.ResponseStatusCode, te.Code, te.MessageEscaped ?? $"HTTP {api.ResponseStatusCode}", data, organizationId, headers, error);
        }
        return new TillorApiException(api.ResponseStatusCode, null, $"HTTP {api.ResponseStatusCode}", new Dictionary<string, object?>(), organizationId, headers, error);
    }

    /// <summary>Schema-less JSON (UntypedNode trees, JsonElements) as plain values.</summary>
    internal static object? Plain(object? value) => value switch
    {
        UntypedArray a => a.GetValue().Select(Plain).ToList(),
        UntypedObject o => o.GetValue().ToDictionary(kv => kv.Key, kv => Plain(kv.Value)),
        UntypedString s => s.GetValue(),
        UntypedBoolean b => b.GetValue(),
        UntypedInteger i => i.GetValue(),
        UntypedLong l => l.GetValue(),
        UntypedDouble d => d.GetValue(),
        UntypedFloat f => f.GetValue(),
        UntypedDecimal m => m.GetValue(),
        UntypedNull => null,
        System.Text.Json.JsonElement e => e.ValueKind switch
        {
            System.Text.Json.JsonValueKind.Object => e.EnumerateObject().ToDictionary(p => p.Name, p => Plain(p.Value)),
            System.Text.Json.JsonValueKind.Array => e.EnumerateArray().Select(x => Plain(x)).ToList(),
            System.Text.Json.JsonValueKind.String => e.GetString(),
            System.Text.Json.JsonValueKind.Number => e.TryGetInt64(out var n) ? n : e.GetDouble(),
            System.Text.Json.JsonValueKind.True => true,
            System.Text.Json.JsonValueKind.False => false,
            _ => null,
        },
        _ => value,
    };
}

internal static class RetryAfterParser
{
    public static TimeSpan? Parse(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)) return TimeSpan.FromSeconds(Math.Max(0, seconds));
        if (DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date))
        {
            var wait = date - DateTimeOffset.UtcNow;
            return wait < TimeSpan.Zero ? TimeSpan.Zero : wait;
        }
        return null;
    }
}
