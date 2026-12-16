using System.Text.Json;
using Tillor;
namespace Tillor.Tests;
internal static class ReadmeSnippets
{
    public static async Task Compile(TillorClient tillor)
    {
        var page = await tillor.Customers.PageAsync(new() { Search = "Peeters", Limit = 25 });
        var groups = await tillor.PaymentGroups.PageAsync(new()
        {
            Metadata = new Dictionary<string, object?> { ["externalShiftId"] = "shift-7" },
            Status = Filter.In("OPEN", "ASSIGNED"),
            CreatedAt = Filter.Range(from: DateTimeOffset.UtcNow.AddDays(-7)),
            InvoiceId = Filter.Null,
            Name = Filter.Contains("shift", caseInsensitive: true),
        });
        var some = await tillor.Customers.PageAsync(new() { Status = new[] { "ACTIVE", "LEAD" } });
        var first = await tillor.Customers.PageAsync(new() { Status = "ACTIVE" });
        await foreach (var customer in tillor.Customers.IterateAsync(new() { Status = "ACTIVE" })) Console.WriteLine(customer.Id);
        var group = await tillor.PaymentGroups.GetAsync("pg_1");
        var shift = group.Metadata?.GetProperty("externalShiftId").GetString();
        await tillor.PaymentGroups.CreateAsync(new() { Name = "Shift 7", Metadata = JsonSerializer.SerializeToElement(new { externalShiftId = "shift-7" }) });
        _ = new TillorClient(new TillorOptions { ApiKey = "k", BaseUrl = new Uri("https://tillor.eu/api") });
    }
}
