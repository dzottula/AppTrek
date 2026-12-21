using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading.Tasks;

static class Site {
    public const string Origin = "https://apptrek.invalid";
}

static class LoopbackTests {
    static string Send(int port, string path, string host, string origin) {
        using (var socket = new TcpClient("127.0.0.1", port)) {
            socket.ReceiveTimeout = 4000;
            var stream = socket.GetStream();
            var bytes = Encoding.ASCII.GetBytes(path + " HTTP/1.1\r\nHost: " + host +
                "\r\nOrigin: " + origin + (path.StartsWith("POST") ? "\r\nContent-Length: 2\r\n\r\n{}" : "\r\n\r\n"));
            stream.Write(bytes, 0, bytes.Length);
            try { return new StreamReader(stream).ReadToEnd(); }
            catch (IOException) { return ""; }
        }
    }

    static int checks;
    static void Check(bool ok) {
        ++checks;
        if (!ok) throw new Exception("Unexpected local response at check " + checks);
    }

    static void Main() {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try {
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            const string host = "127.0.0.1:18089";
            var pair = Task.Run(() => SignIn.Read(listener, null));
            Check(Send(port, "POST /pair", host, "https://other.invalid") == "");
            Check(Send(port, "POST /pair", "other.invalid", Site.Origin) == "");
            Check(Send(port, "OPTIONS /pair", host, Site.Origin).Contains("Allow-Origin: " + Site.Origin));
            Check(Send(port, "POST /pair", host, Site.Origin).EndsWith("paired"));
            Check(pair.Wait(4000) && pair.Result == "{}");
            var callback = Task.Run(() => SignIn.Read(listener, "match"));
            Check(Send(port, "GET /chatgpt-callback.html?state=wrong", host, "") == "");
            Check(Send(port, "GET /chatgpt-callback.html?state=match", host, "").Contains("no-store"));
            Check(callback.Wait(4000) && callback.Result == "state=match");
            Console.WriteLine("Loopback checks passed");
        } finally { listener.Stop(); }
    }
}
