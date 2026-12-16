using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Tillor;
using Tillor.Generated.Orgs.Item.PaymentGroups;
using Xunit;

namespace Tillor.Tests;

/// <summary>A local HTTP server that records requests and answers with a handler.</summary>
public sealed class MockServer : IDisposable
{
    public sealed record Seen(string Method, string Path, System.Collections.Specialized.NameValueCollection Query, WebHeaderCollection Headers, string Body, string RawUrl = "");

    private readonly HttpListener _listener = new();
    public ConcurrentQueue<Seen> Requests { get; } = new();
    public Func<Seen, (int Status, string Body, Dictionary<string, string>? Headers)?> Handler { get; set; } = _ => (200, "{}", null);
    public string BaseUrl { get; }

    public MockServer()
    {
        var port = FreePort();
        BaseUrl = $"http://127.0.0.1:{port}";
        _listener.Prefixes.Add(BaseUrl + "/");
        _listener.Start();
        _ = Task.Run(Loop);
    }

    private static int FreePort()
    {
        var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        var port = ((IPEndPoint)l.LocalEndpoint).Port;
        l.Stop();
        return port;
    }

    private async Task Loop()
    {
        while (_listener.IsListening)
        {
            HttpListenerContext ctx;
            try { ctx = await _listener.GetContextAsync(); } catch { return; }
            using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
            var seen = new Seen(ctx.Request.HttpMethod, ctx.Request.Url!.AbsolutePath, ctx.Request.QueryString, (WebHeaderCollection)ctx.Request.Headers, await reader.ReadToEndAsync(), ctx.Request.RawUrl ?? "");
            Requests.Enqueue(seen);
            var answer = Handler(seen);
            if (answer is null) continue; // never answer: lets a timeout happen
            var (status, body, headers) = answer.Value;
            ctx.Response.StatusCode = status;
            ctx.Response.ContentType = "application/json";
            foreach (var (k, v) in headers ?? new()) ctx.Response.Headers[k] = v;
            var bytes = Encoding.UTF8.GetBytes(body);
            await ctx.Response.OutputStream.WriteAsync(bytes);
            ctx.Response.Close();
        }
    }

    public void Dispose() => _listener.Close();
}

public sealed class SmokeTests : IDisposable
{
    private readonly MockServer _server = new();
    private static readonly TillorRetryOptions Fast = new() { MaxRetries = 3, BaseDelay = TimeSpan.FromMilliseconds(1), MaxDelay = TimeSpan.FromMilliseconds(5) };

    private static string Meta(int page, int pageCount) =>
        $"{{\"page\":{page},\"limit\":2,\"total\":{pageCount * 2},\"pageCount\":{pageCount},\"from\":0,\"to\":0,\"durationMs\":1,\"hasNextPage\":{(page < pageCount ? "true" : "false")},\"hasPreviousPage\":{(page > 1 ? "true" : "false")},\"nextPage\":{(page < pageCount ? (page + 1).ToString() : "null")},\"previousPage\":{(page > 1 ? (page - 1).ToString() : "null")}}}";

    private static string Error(int status, string code, string message, string? domainCode = null, string extra = "") =>
        $"{{\"defined\":true,\"code\":\"{code}\",\"status\":{status},\"message\":\"{message}\",\"data\":{{\"traceId\":\"t-1\",\"spanId\":\"s-1\"{(domainCode is null ? "" : $",\"domainCode\":\"{domainCode}\"")}{extra}}}}}";

    private TillorClient Client(string? organization = "org_1", TillorRetryOptions? retry = null, TimeSpan? timeout = null, TillorHooks? hooks = null) =>
        new(new TillorOptions { ApiKey = "key_test", Organization = organization, BaseUrl = new Uri(_server.BaseUrl), Retry = retry ?? Fast, Timeout = timeout ?? TimeSpan.FromSeconds(10), Hooks = hooks ?? new() });

    public void Dispose() => _server.Dispose();

    [Fact]
    public async Task Lists_payment_groups_with_include_and_withStats_on_a_slug()
    {
        _server.Handler = _ => (200, $"{{\"items\":[{{\"id\":\"pg_1\",\"status\":\"OPEN\"}}],\"meta\":{Meta(1, 1)}}}", null);
        var tillor = Client("camping-de-vlasaard");
        var page = await tillor.PaymentGroups.PageAsync(new() { Include = [GetIncludeQueryParameterType.Invoice, GetIncludeQueryParameterType.Payments], WithStats = true, Limit = 2 });
        Assert.Equal("pg_1", Assert.Single(page).Id);
        var seen = Assert.Single(_server.Requests);
        Assert.Equal("/orgs/camping-de-vlasaard/payment-groups", seen.Path);
        Assert.Equal(new[] { "invoice", "payments" }, seen.Query.GetValues("include"));
        Assert.Equal("true", seen.Query["withStats"]);
        Assert.Equal("key_test", seen.Headers["x-api-key"]);
        Assert.StartsWith("tillor-sdk-dotnet/", seen.Headers["User-Agent"]);
    }

    [Fact]
    public async Task Iterates_every_page()
    {
        _server.Handler = s =>
        {
            var page = int.Parse(s.Query["page"] ?? "1");
            return (200, $"{{\"items\":[{{\"id\":\"c{page}a\"}},{{\"id\":\"c{page}b\"}}],\"meta\":{Meta(page, 3)}}}", null);
        };
        var ids = new List<string?>();
        await foreach (var c in Client().Customers.IterateAsync(new() { Search = "jan", Limit = 2 })) ids.Add(c.Id);
        Assert.Equal(new[] { "c1a", "c1b", "c2a", "c2b", "c3a", "c3b" }, ids);
        Assert.Equal(new[] { null, "2", "3" }, _server.Requests.Select(r => r.Query["page"]));
        Assert.All(_server.Requests, r => Assert.Equal("jan", r.Query["search"]));
    }

    [Fact]
    public async Task Throws_TillorApiException_with_domainCode_and_organization()
    {
        _server.Handler = _ => (409, Error(409, "CONFLICT", "Group is assigned", "PAYMENT_GROUP_ASSIGNED"), null);
        var tillor = Client(organization: null);
        var e = await Assert.ThrowsAsync<TillorApiException>(() => tillor.Organization("org_7").PaymentGroups.DeleteAsync("pg_1"));
        Assert.Equal(409, e.StatusCode);
        Assert.Equal("CONFLICT", e.Code);
        Assert.Equal("Group is assigned", e.Title);
        Assert.Equal("PAYMENT_GROUP_ASSIGNED", e.DomainCode);
        Assert.Equal("t-1", e.TraceId);
        Assert.Equal("org_7", e.OrganizationId);
    }

    [Fact]
    public async Task Exposes_validation_issues_and_the_first_field()
    {
        _server.Handler = _ => (400, Error(400, "BAD_REQUEST", "Input validation failed", extra: ",\"issues\":[{\"path\":[\"email\"],\"message\":\"Invalid email\"}]"), null);
        var e = await Assert.ThrowsAsync<TillorApiException>(() => Client().Customers.CreateAsync(new() { FirstName = "A" }));
        Assert.Equal("email", e.Field);
    }

    [Fact]
    public async Task Retries_a_GET_on_429_honouring_RetryAfter()
    {
        var calls = 0;
        var delays = new List<TimeSpan>();
        _server.Handler = _ => ++calls == 1 ? (429, Error(429, "TOO_MANY_REQUESTS", "slow down"), new() { ["Retry-After"] = "0" }) : (200, "{\"id\":\"pg_1\"}", null);
        var group = await Client(hooks: new() { OnRetry = e => delays.Add(e.Delay) }).PaymentGroups.GetAsync("pg_1");
        Assert.Equal("pg_1", group.Id);
        Assert.Equal(2, calls);
        Assert.Equal(new[] { TimeSpan.Zero }, delays);
    }

    [Fact]
    public async Task Does_not_retry_a_POST_without_an_IdempotencyKey_and_does_with_one()
    {
        _server.Handler = _ => (503, Error(503, "SERVICE_UNAVAILABLE", "down"), null);
        var tillor = Client();
        await Assert.ThrowsAsync<TillorApiException>(() => tillor.PaymentGroups.CreateAsync(new PaymentGroupsPostRequestBody()));
        Assert.Single(_server.Requests);
        _server.Requests.Clear();
        await Assert.ThrowsAsync<TillorApiException>(() => tillor.PaymentGroups.CreateAsync(new PaymentGroupsPostRequestBody(), new RequestOptions { IdempotencyKey = "abc" }));
        Assert.Equal(4, _server.Requests.Count);
        Assert.Equal("abc", _server.Requests.First().Headers["Idempotency-Key"]);
    }

    [Fact]
    public async Task Fails_fast_without_an_organization()
    {
        await Assert.ThrowsAsync<TillorConfigurationException>(() => Client(organization: null).Customers.PageAsync());
        Assert.Empty(_server.Requests);
    }

    [Fact]
    public async Task Scoped_clients_carry_their_own_organization_and_credentials()
    {
        _server.Handler = _ => (200, $"{{\"items\":[],\"meta\":{Meta(1, 1)}}}", null);
        var tillor = Client("org_a");
        var tenant = tillor.Organization("org_b", new TillorCredentials { AccessToken = "tok_b" });
        await Task.WhenAll(tillor.Customers.PageAsync(), tenant.Customers.PageAsync());
        var byPath = _server.Requests.ToDictionary(r => r.Path);
        Assert.Equal("key_test", byPath["/orgs/org_a/customers"].Headers["x-api-key"]);
        Assert.Equal("Bearer tok_b", byPath["/orgs/org_b/customers"].Headers["Authorization"]);
        Assert.Null(byPath["/orgs/org_b/customers"].Headers["x-api-key"]);
        Assert.Equal("org_a", tillor.OrganizationId);
    }

    [Fact]
    public async Task Credential_provider_is_cached_per_organization_and_refreshed_once_on_401()
    {
        var asked = new ConcurrentQueue<string>();
        var generation = 0;
        var tillor = new TillorClient(new TillorOptions
        {
            BaseUrl = new Uri(_server.BaseUrl),
            Credentials = (org, force, _) =>
            {
                asked.Enqueue($"{org}:{force}");
                return ValueTask.FromResult(new AccessToken($"{org}-{(force ? ++generation : 0)}", DateTimeOffset.UtcNow.AddHours(1)));
            },
        });
        _server.Handler = s => s.Headers["Authorization"] == "Bearer org_x-0" ? (401, Error(401, "UNAUTHORIZED", "expired"), null) : (200, $"{{\"items\":[],\"meta\":{Meta(1, 1)}}}", null);
        await tillor.Organization("org_y").Customers.PageAsync();
        await tillor.Organization("org_y").Customers.PageAsync();
        await tillor.Organization("org_x").PaymentGroups.PageAsync();
        Assert.Equal(new[] { "org_y:False", "org_x:False", "org_x:True" }, asked);
        Assert.Equal("Bearer org_x-1", _server.Requests.Last().Headers["Authorization"]);
    }

    [Fact]
    public async Task Times_out_retries_and_throws_TillorConnectionException()
    {
        _server.Handler = _ => null;
        var tillor = Client(retry: Fast with { MaxRetries = 1 }, timeout: TimeSpan.FromMilliseconds(100));
        var e = await Assert.ThrowsAsync<TillorConnectionException>(() => tillor.PaymentGroups.GetAsync("pg_1"));
        Assert.True(e.TimedOut);
        Assert.Equal(2, _server.Requests.Count);
    }

    [Fact]
    public async Task Cancels_with_a_CancellationToken()
    {
        _server.Handler = _ => null;
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Client().PaymentGroups.GetAsync("pg_1", cancellationToken: cts.Token));
    }

    [Fact]
    public async Task Uploads_a_document_as_multipart()
    {
        _server.Handler = _ => (200, "{\"id\":\"doc_1\"}", null);
        await Client().Documents.UploadAsync(new MultipartInput
        {
            ["file"] = new FileInput(Encoding.UTF8.GetBytes("%PDF-1.7"), "contract.pdf", "application/pdf"),
            ["customerId"] = "cus_1",
        });
        var seen = Assert.Single(_server.Requests);
        Assert.Equal("/orgs/org_1/documents/upload", seen.Path);
        Assert.StartsWith("multipart/form-data", seen.Headers["Content-Type"]);
        Assert.Contains("filename=\"contract.pdf\"", seen.Body);
        Assert.Contains("%PDF-1.7", seen.Body);
        Assert.Contains("cus_1", seen.Body);
    }

    [Fact]
    public async Task AddTillor_registers_one_shared_client()
    {
        _server.Handler = _ => (200, "{\"id\":\"pg_1\"}", null);
        var services = new ServiceCollection().AddTillor(new TillorOptions { ApiKey = "k", BaseUrl = new Uri(_server.BaseUrl) }).BuildServiceProvider();
        var tillor = services.GetRequiredService<TillorClient>();
        Assert.Same(tillor, services.GetRequiredService<TillorClient>());
        await tillor.Organization("org_di").PaymentGroups.GetAsync("pg_1");
        Assert.Equal("/orgs/org_di/payment-groups/pg_1", _server.Requests.Single().Path);
    }

    [Fact]
    public async Task Follows_a_redirect_to_the_file_without_sending_credentials_to_its_host()
    {
        using var storage = new MockServer();
        storage.Handler = _ => (200, "%PDF-1.7", null);
        _server.Handler = _ => (307, "", new() { ["Location"] = storage.BaseUrl + "/doc_1.pdf?sig=abc" });
        var tillor = new TillorClient(new TillorOptions { AccessToken = "secret_token", Organization = "o", BaseUrl = new Uri(_server.BaseUrl), Retry = Fast });
        await using var file = await tillor.Documents.GetPdfAsync("doc_1");
        using var reader = new StreamReader(file);
        Assert.Equal("%PDF-1.7", await reader.ReadToEndAsync());
        Assert.Equal("Bearer secret_token", Assert.Single(_server.Requests).Headers["Authorization"]);
        var hop = Assert.Single(storage.Requests);
        Assert.Null(hop.Headers["Authorization"]);
        Assert.Null(hop.Headers["x-api-key"]);
    }

    [Fact]
    public async Task Does_not_send_an_api_key_to_the_host_a_file_redirect_points_at()
    {
        using var storage = new MockServer();
        storage.Handler = _ => (200, "%PDF-1.7", null);
        _server.Handler = _ => (307, "", new() { ["Location"] = storage.BaseUrl + "/doc_1.pdf?sig=abc" });
        var tillor = new TillorClient(new TillorOptions { ApiKey = "secret_key", Organization = "o", BaseUrl = new Uri(_server.BaseUrl), Retry = Fast });
        await using var file = await tillor.Documents.GetPdfAsync("doc_1");
        Assert.Equal("secret_key", Assert.Single(_server.Requests).Headers["x-api-key"]);
        Assert.Null(Assert.Single(storage.Requests).Headers["x-api-key"]);
    }

    [Fact]
    public async Task Returns_the_redirect_target_of_a_location_operation_without_following_it()
    {
        _server.Handler = _ => (302, "", new() { ["Location"] = "https://pay.google.com/gp/v/save/eyJhbGciOi" });
        var ctx = Client("o").Context;
        var meta = new OperationMeta("walletPass.google", "GET", true, true, new[] { "id" }, "organizationId");
        Task<string> Run(string id) => ctx.SendAsync(meta, new[] { id },
            (a, p) => new Tillor.Generated.Orgs.Item.WalletPass.AccessMethods.Item.Google.GoogleRequestBuilder(p, a),
            (b, c, ct) => ctx.LocationAsync(b.ToGetRequestInformation(c), new() { { "404", Tillor.Generated.Models.TillorError.CreateFromDiscriminatorValue } }, ct),
            (Microsoft.Kiota.Abstractions.DefaultQueryParameters?)null, null, null, default);

        Assert.Equal("https://pay.google.com/gp/v/save/eyJhbGciOi", await Run("am_1"));
        Assert.Equal("/orgs/o/wallet-pass/access-methods/am_1/google", Assert.Single(_server.Requests).Path);

        _server.Handler = _ => (302, "", new() { ["Location"] = "/api/wallet/landing?x=1" });
        Assert.Equal(_server.BaseUrl + "/api/wallet/landing?x=1", await Run("am_1"));

        _server.Handler = _ => (404, Error(404, "NOT_FOUND", "No such pass", "ACCESS_METHOD_NOT_FOUND"), null);
        var e = await Assert.ThrowsAsync<TillorApiException>(() => Run("am_x"));
        Assert.Equal(404, e.StatusCode);
        Assert.Equal("ACCESS_METHOD_NOT_FOUND", e.DomainCode);
    }

    [Fact]
    public async Task Leaves_out_an_empty_include_list_but_refuses_an_empty_filter_list()
    {
        _server.Handler = _ => (200, $"{{\"items\":[],\"meta\":{Meta(1, 1)}}}", null);
        await Client().PaymentGroups.PageAsync(new() { Include = [], Limit = 5 });
        Assert.Equal("limit=5", RawQuery(Assert.Single(_server.Requests)));
        var error = await Assert.ThrowsAsync<TillorConfigurationException>(() => Client().PaymentGroups.PageAsync(new() { Status = Array.Empty<string>() }));
        Assert.Contains("empty list", error.Message);
        Assert.Single(_server.Requests);
    }

    [Theory]
    [InlineData("https://api.tillor.eu", "https://api.tillor.eu")]
    [InlineData("https://api.tillor.eu/", "https://api.tillor.eu")]
    [InlineData("https://tillor.eu/api/", "https://tillor.eu/api")]
    [InlineData("https://tillor.eu", "https://tillor.eu/api")]
    [InlineData("https://staging.tillor.eu/api", "https://staging.tillor.eu/api")]
    [InlineData("https://tillor.test", "https://tillor.test")]
    public void Takes_the_base_url_as_the_api_root(string baseUrl, string expected)
        => Assert.Equal(expected, TillorClient.NormalizeBaseUrl(new Uri(baseUrl)));

    private static string RawQuery(MockServer.Seen seen) => seen.RawUrl.Contains('?') ? seen.RawUrl[(seen.RawUrl.IndexOf('?') + 1)..] : "";

    [Fact]
    public async Task Sends_a_metadata_filter_in_bracket_notation()
    {
        _server.Handler = _ => (200, $"{{\"items\":[],\"meta\":{Meta(1, 1)}}}", null);
        await Client().PaymentGroups.PageAsync(new()
        {
            Limit = 5,
            SortBy = Tillor.Generated.Orgs.Item.PaymentGroups.GetSortByQueryParameterType.CreatedAt,
            Metadata = new Dictionary<string, object?> { ["externalShiftId"] = "shift 7" },
        });
        Assert.Equal("limit=5&sortBy=createdAt&metadata[externalShiftId]=shift%207", RawQuery(Assert.Single(_server.Requests)));
    }

    [Fact]
    public async Task Sends_in_filters_date_ranges_include_lists_and_null()
    {
        _server.Handler = _ => (200, $"{{\"items\":[],\"meta\":{Meta(1, 1)}}}", null);
        await Client().PaymentGroups.PageAsync(new()
        {
            Include = [GetIncludeQueryParameterType.Invoice, GetIncludeQueryParameterType.Payments],
            Status = Filter.In("OPEN", "ASSIGNED"),
            CreatedAt = Filter.Range(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero), new DateTimeOffset(2026, 2, 1, 12, 0, 0, TimeSpan.FromHours(1))),
            InvoiceId = Filter.Null,
            Name = new[] { "a", "b" },
        });
        Assert.Equal(
            "include=invoice&include=payments&invoiceId=null&status[in][0]=OPEN&status[in][1]=ASSIGNED"
            + "&createdAt[from]=2026-01-01T00%3A00%3A00.000Z&createdAt[to]=2026-02-01T11%3A00%3A00.000Z&name=a&name=b",
            RawQuery(Assert.Single(_server.Requests)));
    }

    [Fact]
    public async Task Refuses_a_filter_it_cannot_send()
    {
        var error = await Assert.ThrowsAsync<TillorConfigurationException>(() => Client().PaymentGroups.PageAsync(new() { Status = Filter.In() }));
        Assert.Contains("'status'", error.Message);
        Assert.Contains("empty list", error.Message);
        Assert.Empty(_server.Requests);
        await Assert.ThrowsAsync<TillorConfigurationException>(() => Client().PaymentGroups.PageAsync(new() { Metadata = new Dictionary<string, object?> { ["a[b]"] = "x" } }));
    }

    [Fact]
    public async Task Returns_free_json_as_a_JsonElement_and_writes_it_back()
    {
        _server.Handler = _ => (200, "{\"id\":\"pg_1\",\"metadata\":{\"externalShiftId\":\"s1\",\"tries\":3,\"tags\":[\"a\"]},\"extra\":{\"x\":1}}", null);
        var group = await Client().PaymentGroups.GetAsync("pg_1");
        var metadata = Assert.IsType<System.Text.Json.JsonElement>(group.Metadata);
        Assert.Equal("s1", metadata.GetProperty("externalShiftId").GetString());
        Assert.Equal(3, metadata.GetProperty("tries").GetInt32());
        Assert.Equal("a", metadata.GetProperty("tags")[0].GetString());
        var extra = Assert.IsType<System.Text.Json.JsonElement>(group.AdditionalData["extra"]);
        Assert.Equal(1, extra.GetProperty("x").GetInt32());

        _server.Handler = _ => (200, "{\"id\":\"pg_2\"}", null);
        await Client().PaymentGroups.CreateAsync(new Tillor.Generated.Orgs.Item.PaymentGroups.PaymentGroupsPostRequestBody
        {
            Name = "Shift",
            Metadata = System.Text.Json.JsonSerializer.SerializeToElement(new Dictionary<string, object> { ["externalShiftId"] = "s2" }),
        });
        Assert.Contains("\"metadata\":{\"externalShiftId\":\"s2\"}", _server.Requests.Last().Body);
    }

    [Theory]
    [InlineData("/api")]
    [InlineData("/api/")]
    public async Task Accepts_a_base_url_with_a_path(string path)
    {
        _server.Handler = _ => (200, "{\"id\":\"pg_1\"}", null);
        var tillor = new TillorClient(new TillorOptions { ApiKey = "k", Organization = "o", BaseUrl = new Uri(_server.BaseUrl + path), Retry = Fast });
        await tillor.PaymentGroups.GetAsync("pg_1");
        Assert.Equal("/api/orgs/o/payment-groups/pg_1", Assert.Single(_server.Requests).Path);
    }
}
