using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace Tillor;

/// <summary>
/// A query filter in any shape the Tillor API accepts: a value, a list of values, an object such as
/// <c>{in, notIn}</c>, <c>{contains}</c>, <c>{from, to}</c> or <c>{min, max}</c>, or <see cref="Null"/>.
/// Strings, numbers, booleans, dates and arrays convert implicitly.
/// </summary>
public sealed class Filter
{
    internal Filter(object? value) => Value = value;

    internal object? Value { get; }

    /// <summary>Matches rows where the field is empty (sent as <c>null</c>).</summary>
    public static Filter Null { get; } = new(QueryNull.Instance);

    /// <summary>One of these values: <c>{in: [...]}</c>.</summary>
    public static Filter In(params string[] values) => new(new Dictionary<string, object?> { ["in"] = values });

    /// <summary>None of these values: <c>{notIn: [...]}</c>.</summary>
    public static Filter NotIn(params string[] values) => new(new Dictionary<string, object?> { ["notIn"] = values });

    /// <summary>Text that contains <paramref name="value"/>: <c>{contains, mode}</c>.</summary>
    public static Filter Contains(string value, bool caseInsensitive = false) => Text("contains", value, caseInsensitive);

    /// <summary>Text that starts with <paramref name="value"/>: <c>{startsWith, mode}</c>.</summary>
    public static Filter StartsWith(string value, bool caseInsensitive = false) => Text("startsWith", value, caseInsensitive);

    /// <summary>Text that ends with <paramref name="value"/>: <c>{endsWith, mode}</c>.</summary>
    public static Filter EndsWith(string value, bool caseInsensitive = false) => Text("endsWith", value, caseInsensitive);

    /// <summary>A date range, either end open: <c>{from, to}</c>.</summary>
    public static Filter Range(DateTimeOffset? from = null, DateTimeOffset? to = null)
    {
        var range = new Dictionary<string, object?>();
        if (from is not null) range["from"] = from.Value;
        if (to is not null) range["to"] = to.Value;
        return new(range);
    }

    /// <summary>A number range, either end open: <c>{min, max}</c>.</summary>
    public static Filter Between(double? min = null, double? max = null)
    {
        var range = new Dictionary<string, object?>();
        if (min is not null) range["min"] = min.Value;
        if (max is not null) range["max"] = max.Value;
        return new(range);
    }

    /// <summary>
    /// Any other shape, as a tree of dictionaries, lists and values, for example
    /// <c>Filter.Of(new Dictionary&lt;string, object?&gt; { ["or"] = new[] { ... } })</c>.
    /// </summary>
    public static Filter Of(object? value) => new(value ?? QueryNull.Instance);

    private static Filter Text(string op, string value, bool caseInsensitive)
    {
        var filter = new Dictionary<string, object?> { [op] = value };
        if (caseInsensitive) filter["mode"] = "insensitive";
        return new(filter);
    }

    /// <summary>Equal to this text.</summary>
    public static implicit operator Filter(string value) => new(value);
    /// <summary>Any of these values.</summary>
    public static implicit operator Filter(string[] values) => new(values);
    /// <summary>Any of these values.</summary>
    public static implicit operator Filter(List<string> values) => new(values);
    /// <summary>Equal to this number.</summary>
    public static implicit operator Filter(int value) => new(value);
    /// <summary>Equal to this number.</summary>
    public static implicit operator Filter(long value) => new(value);
    /// <summary>Equal to this number.</summary>
    public static implicit operator Filter(double value) => new(value);
    /// <summary>Equal to this number.</summary>
    public static implicit operator Filter(decimal value) => new(value);
    /// <summary>Equal to this boolean.</summary>
    public static implicit operator Filter(bool value) => new(value);
    /// <summary>Equal to this moment.</summary>
    public static implicit operator Filter(DateTimeOffset value) => new(value);
    /// <summary>An object filter such as <c>{in, notIn}</c>.</summary>
    public static implicit operator Filter(Dictionary<string, object?> value) => new(value);
}

/// <summary>The literal <c>null</c> in a query string.</summary>
internal sealed class QueryNull
{
    public static readonly QueryNull Instance = new();
    private QueryNull() { }
}

/// <summary>A generated query class: its parameters in the order the spec lists them.</summary>
internal interface ITillorQuery
{
    IEnumerable<KeyValuePair<string, object?>> Parameters();
}

/// <summary>
/// Writes query parameters the way the Tillor API reads them (bracket notation): <c>a[b]=c</c> for objects,
/// <c>a=x&amp;a=y</c> for a top-level list, <c>a[b][0]=x</c> for a nested list. A value it cannot write throws.
/// </summary>
internal static class QueryString
{
    // Lists that choose what the response contains rather than which rows match: an empty one asks for nothing
    // extra, so it is left out. An empty filter list still throws, because leaving a filter out widens the result.
    private static readonly HashSet<string> OmitWhenEmpty = new(StringComparer.Ordinal) { "include", "fields" };

    public static string? Build(string operation, ITillorQuery? query)
    {
        if (query is null) return null;
        var parts = new List<string>();
        foreach (var (name, value) in query.Parameters())
        {
            if (value is null) continue;
            if (OmitWhenEmpty.Contains(name) && Unwrap(value) is IEnumerable list and not string && !list.Cast<object?>().Any()) continue;
            Write(operation, name, EncodeKey(name), Unwrap(value), parts, nested: false);
        }
        return parts.Count == 0 ? null : string.Join("&", parts);
    }

    private static object? Unwrap(object? value) => value is Filter f ? f.Value : value;

    private static void Write(string operation, string param, string key, object? value, List<string> parts, bool nested)
    {
        value = Unwrap(value);
        switch (value)
        {
            case null:
            case QueryNull:
                parts.Add($"{key}=null");
                return;
            case JsonElement element:
                WriteJson(operation, param, key, element, parts, nested);
                return;
            case string or bool or DateTimeOffset or DateTime or Guid or Enum
                or int or long or short or byte or uint or ulong or ushort or sbyte or double or float or decimal:
                parts.Add($"{key}={Encode(Scalar(operation, param, value))}");
                return;
            case IDictionary<string, object?> dict:
                WriteObject(operation, param, key, dict.Select(kv => new KeyValuePair<string, object?>(kv.Key, kv.Value)), parts);
                return;
            case IDictionary dict:
                WriteObject(operation, param, key, dict.Keys.Cast<object>().Select(k => new KeyValuePair<string, object?>(k as string
                    ?? throw Error(operation, param, $"has a key of type {k.GetType().Name}; keys must be strings"), dict[k])), parts);
                return;
            case IEnumerable list:
                var items = list.Cast<object?>().ToList();
                if (items.Count == 0) throw Error(operation, param, "is an empty list, which a query string cannot express");
                var indexed = nested || items.Any(i => IsStructured(Unwrap(i)));
                for (var i = 0; i < items.Count; i++)
                    Write(operation, param, indexed ? $"{key}[{i}]" : key, items[i], parts, nested: true);
                return;
            default:
                throw Error(operation, param, $"has a value of type {value.GetType().Name} that cannot be sent in a query string");
        }
    }

    private static void WriteObject(string operation, string param, string key, IEnumerable<KeyValuePair<string, object?>> entries, List<string> parts)
    {
        foreach (var (k, v) in entries)
        {
            if (k.IndexOfAny(new[] { '[', ']' }) >= 0) throw Error(operation, param, $"has a key '{k}' with [ or ]");
            Write(operation, param, $"{key}[{EncodeKey(k)}]", v, parts, nested: true);
        }
    }

    private static void WriteJson(string operation, string param, string key, JsonElement element, List<string> parts, bool nested)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                WriteObject(operation, param, key, element.EnumerateObject().Select(p => new KeyValuePair<string, object?>(p.Name, p.Value)), parts);
                return;
            case JsonValueKind.Array:
                Write(operation, param, key, element.EnumerateArray().Select(e => (object?)e).ToList(), parts, nested);
                return;
            case JsonValueKind.String:
                parts.Add($"{key}={Encode(element.GetString()!)}");
                return;
            case JsonValueKind.Number:
                parts.Add($"{key}={Encode(element.GetRawText())}");
                return;
            case JsonValueKind.True:
            case JsonValueKind.False:
                parts.Add($"{key}={(element.GetBoolean() ? "true" : "false")}");
                return;
            case JsonValueKind.Null:
                parts.Add($"{key}=null");
                return;
            default:
                throw Error(operation, param, $"has a JSON value of kind {element.ValueKind}");
        }
    }

    private static bool IsStructured(object? value) =>
        value is IDictionary || value is IDictionary<string, object?> || value is JsonElement { ValueKind: JsonValueKind.Object or JsonValueKind.Array }
        || (value is IEnumerable && value is not string);

    private static string Scalar(string operation, string param, object value) => value switch
    {
        string s => s,
        bool b => b ? "true" : "false",
        DateTimeOffset d => d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        DateTime d => (d.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(d, DateTimeKind.Utc) : d.ToUniversalTime())
            .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        double d when double.IsNaN(d) || double.IsInfinity(d) => throw Error(operation, param, "is not a finite number"),
        float f when float.IsNaN(f) || float.IsInfinity(f) => throw Error(operation, param, "is not a finite number"),
        double d => d.ToString("R", CultureInfo.InvariantCulture),
        float f => f.ToString("R", CultureInfo.InvariantCulture),
        Enum e => EnumValue(e),
        IFormattable f => f.ToString(null, CultureInfo.InvariantCulture),
        _ => value.ToString() ?? string.Empty,
    };

    /// <summary>The wire value of a generated enum (its EnumMember value).</summary>
    private static string EnumValue(Enum value)
    {
        var name = value.ToString();
        var member = value.GetType().GetField(name);
        return member?.GetCustomAttributes(typeof(System.Runtime.Serialization.EnumMemberAttribute), false)
            .OfType<System.Runtime.Serialization.EnumMemberAttribute>().FirstOrDefault()?.Value ?? name;
    }

    private static TillorConfigurationException Error(string operation, string param, string problem) =>
        new($"{operation}: query parameter '{param}' {problem}.");

    /// <summary>Like JavaScript's encodeURIComponent.</summary>
    private static string Encode(string value) => Uri.EscapeDataString(value).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");

    /// <summary>A key segment, encoded like a value; the brackets between segments stay literal.</summary>
    private static string EncodeKey(string key) => Encode(key);
}
