using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using Microsoft.Kiota.Abstractions.Serialization;

namespace Tillor;

/// <summary>
/// Free-form JSON (metadata, settings, translations) comes back as <see cref="JsonElement"/>; build one to send
/// with <c>JsonSerializer.SerializeToElement(value)</c>. The generated models call these helpers.
/// </summary>
public static class TillorJson
{
    /// <summary>Kiota's untyped node as a JsonElement (null stays null).</summary>
    public static JsonElement? ToElement(UntypedNode? node)
    {
        if (node is null || node is UntypedNull) return null;
        using var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer)) Write(writer, node);
        using var doc = JsonDocument.Parse(buffer.ToArray());
        return doc.RootElement.Clone();
    }

    /// <summary>A JsonElement as Kiota's untyped node, for writing a request body.</summary>
    public static UntypedNode? ToNode(JsonElement? element) => element is { } e ? FromElement(e) : null;

    private static UntypedNode FromElement(JsonElement e) => e.ValueKind switch
    {
        JsonValueKind.Object => new UntypedObject(e.EnumerateObject().ToDictionary(p => p.Name, p => FromElement(p.Value))),
        JsonValueKind.Array => new UntypedArray(e.EnumerateArray().Select(FromElement).ToList()),
        JsonValueKind.String => new UntypedString(e.GetString()),
        JsonValueKind.True => new UntypedBoolean(true),
        JsonValueKind.False => new UntypedBoolean(false),
        JsonValueKind.Number when e.TryGetInt64(out var l) => new UntypedLong(l),
        JsonValueKind.Number when e.TryGetDecimal(out var d) => new UntypedDecimal(d),
        JsonValueKind.Number => new UntypedDouble(e.GetDouble()),
        _ => new UntypedNull(),
    };

    private static void Write(Utf8JsonWriter w, UntypedNode? node)
    {
        switch (node)
        {
            case UntypedObject o:
                w.WriteStartObject();
                foreach (var (k, v) in o.GetValue())
                {
                    w.WritePropertyName(k);
                    Write(w, v);
                }
                w.WriteEndObject();
                break;
            case UntypedArray a:
                w.WriteStartArray();
                foreach (var v in a.GetValue()) Write(w, v);
                w.WriteEndArray();
                break;
            case UntypedString s:
                if (s.GetValue() is { } str) w.WriteStringValue(str); else w.WriteNullValue();
                break;
            case UntypedBoolean b: w.WriteBooleanValue(b.GetValue()); break;
            case UntypedInteger i: w.WriteNumberValue(i.GetValue()); break;
            case UntypedLong l: w.WriteNumberValue(l.GetValue()); break;
            case UntypedDecimal d: w.WriteNumberValue(d.GetValue()); break;
            case UntypedDouble d: w.WriteNumberValue(d.GetValue()); break;
            case UntypedFloat f: w.WriteNumberValue(f.GetValue()); break;
            default: w.WriteNullValue(); break;
        }
    }

    /// <summary>
    /// Replaces untyped nodes in <see cref="IAdditionalDataHolder.AdditionalData"/> (fields the model does not
    /// declare) with JsonElements, through the whole response.
    /// </summary>
    internal static T Normalize<T>(T value)
    {
        Visit(value, new HashSet<object>(ReferenceEqualityComparer.Instance));
        return value;
    }

    private static void Visit(object? value, HashSet<object> seen)
    {
        if (value is null || value is string || value is JsonElement || value.GetType().IsValueType || !seen.Add(value)) return;
        if (value is IAdditionalDataHolder holder && holder.AdditionalData is { Count: > 0 } data)
        {
            foreach (var key in data.Keys.ToList())
            {
                if (data[key] is UntypedNode node) data[key] = (object?)ToElement(node) ?? JsonDocument.Parse("null").RootElement.Clone();
            }
        }
        if (value is IEnumerable list && value is not IDictionary)
        {
            foreach (var item in list) Visit(item, seen);
            return;
        }
        if (value is not IParsable && value is not IComposedTypeWrapper) return;
        foreach (var p in value.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            if (p.GetIndexParameters().Length > 0 || p.Name == nameof(IAdditionalDataHolder.AdditionalData)) continue;
            var type = p.PropertyType;
            if (type.IsValueType || type == typeof(string)) continue;
            Visit(p.GetValue(value), seen);
        }
    }
}
