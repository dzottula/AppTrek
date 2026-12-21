// Built with the Windows .NET Framework compiler. No URL ACLs or elevation.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Web;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Map = System.Collections.Generic.Dictionary<string, object>;

static class SignIn {
    const string Local = "127.0.0.1:18089";
    const string Callback = "http://" + Local + "/chatgpt-callback.html";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly HttpClient Http = new HttpClient(new HttpClientHandler {
        AllowAutoRedirect = false, UseCookies = false
    }) { Timeout = TimeSpan.FromSeconds(30) };

    static string HostId() {
        using (var key = Registry.CurrentUser.CreateSubKey(@"Software\AppTrek")) {
            Guid id;
            if (!Guid.TryParse(key.GetValue("HostId") as string, out id)) {
                id = Guid.NewGuid();
                key.SetValue("HostId", id.ToString());
            }
            return id.ToString();
        }
    }

    static Map Post(string ticket, object data) {
        using (var msg = new HttpRequestMessage(HttpMethod.Post, Site.Origin + "/api/v1/chatgpt/helper")) {
            msg.Headers.Add("X-AppTrek-Ticket", ticket);
            msg.Content = new StringContent(Json.Serialize(data), Encoding.UTF8, "application/json");
            using (var response = Http.SendAsync(msg).Result) {
                response.EnsureSuccessStatusCode();
                return Json.Deserialize<Map>(response.Content.ReadAsStringAsync().Result);
            }
        }
    }

    static void Reply(Stream stream, string body) {
        var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n" +
            "Referrer-Policy: no-referrer\r\nContent-Type: text/plain\r\nAccess-Control-Allow-Origin: " +
            Site.Origin + "\r\nAccess-Control-Allow-Private-Network: true\r\nAccess-Control-Allow-Methods: POST\r\n" +
            "Access-Control-Allow-Headers: content-type\r\nContent-Length: " + body.Length + "\r\n\r\n" + body);
        stream.Write(bytes, 0, bytes.Length);
    }

    internal static string Read(TcpListener server, string state) {
        var timer = Stopwatch.StartNew();
        while (timer.Elapsed.TotalSeconds < 300) {
            if (!server.Pending()) { System.Threading.Thread.Sleep(60); continue; }
            using (var socket = server.AcceptTcpClient()) {
                socket.ReceiveTimeout = 3000;
                var stream = socket.GetStream();
                try {
                    var header = new StringBuilder();
                    while (header.Length < 16384) {
                        int c = stream.ReadByte();
                        if (c < 0 || timer.Elapsed.TotalSeconds > 300) throw new IOException();
                        header.Append((char)c);
                        if (c == 10 && header.ToString().EndsWith("\r\n\r\n")) break;
                    }
                    var lines = header.ToString().Split(new [] {"\r\n"}, StringSplitOptions.RemoveEmptyEntries);
                    var fields = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
                    for (int i=1; i<lines.Length; ++i) {
                        int colon = lines[i].IndexOf(':');
                        if (colon > 0) fields[lines[i].Substring(0,colon)] = lines[i].Substring(colon+1).Trim();
                    }
                    if (!fields.ContainsKey("Host") || fields["Host"] != Local) continue;
                    if (state == null) {
                        if (!fields.ContainsKey("Origin") || fields["Origin"] != Site.Origin) continue;
                        if (lines[0] == "OPTIONS /pair HTTP/1.1") { Reply(stream,""); continue; }
                        int n;
                        if (lines[0] != "POST /pair HTTP/1.1" || !fields.ContainsKey("Content-Length")
                            || !int.TryParse(fields["Content-Length"], out n) || n < 1 || n > 512) continue;
                        var bytes = new BinaryReader(stream).ReadBytes(n);
                        Reply(stream, "paired");
                        return Encoding.ASCII.GetString(bytes);
                    }
                    if (!lines[0].StartsWith("GET /chatgpt-callback.html?")) continue;
                    var query = lines[0].Split(' ')[1].Split('?')[1];
                    if (HttpUtility.ParseQueryString(query)["state"] != state) continue;
                    Reply(stream, "Return to AppTrek. You can close this tab.");
                    return query;
                } catch (IOException) { continue; }
            }
        }
        throw new TimeoutException();
    }

    [STAThread]
    static void Main() {
        var listener = new TcpListener(IPAddress.Loopback, 18089);
        try {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            listener.ExclusiveAddressUse = true;
            listener.Start();
            var pair = Json.Deserialize<Dictionary<string,string>>(Read(listener, null));
            var operation = Guid.Parse(pair["operation_id"]);
            var attempt = Post(pair["ticket"], new {operation_id=operation, host_id=HostId()});
            var uri = new Uri((string)attempt["url"]);
            var parameters = HttpUtility.ParseQueryString(uri.Query);
            if (uri.GetLeftPart(UriPartial.Path) != "https://auth.openai.com/api/accounts/authorize"
                || parameters["redirect_uri"] != Callback || String.IsNullOrEmpty(parameters["state"])) throw new Exception();
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) {UseShellExecute=true});
            var result = HttpUtility.ParseQueryString(Read(listener, parameters["state"]));
            var id = result["client_id"] ?? parameters["client_id"];
            if (String.IsNullOrEmpty(result["code"]) || id == "dynamic_agent_client") throw new Exception();
            var form = new FormUrlEncodedContent(new Dictionary<string,string>{
                {"grant_type","authorization_code"}, {"client_id",id}, {"code",result["code"]},
                {"code_verifier",(string)attempt["verifier"]}, {"redirect_uri",Callback},
                {"resource","https://api.openai.com/v1"}});
            using (var response = Http.PostAsync("https://auth.openai.com/api/accounts/oauth/token", form).Result) {
                response.EnsureSuccessStatusCode();
                var tokens = Json.Deserialize<Map>(response.Content.ReadAsStringAsync().Result);
                Post((string)attempt["ticket"], new {operation_id=operation, client_id=id, grant=tokens});
            }
        } catch (Exception) {
            MessageBox.Show("Sign-in failed or expired. Start again in AppTrek.", "AppTrek");
        } finally { listener.Stop(); }
    }
}
