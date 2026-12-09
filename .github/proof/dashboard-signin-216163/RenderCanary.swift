import AppKit
import WebKit

@MainActor
final class RenderCanary: NSObject, WKNavigationDelegate {
    let view: WKWebView
    let window: NSWindow
    let output: URL

    init(output: URL) {
        self.output = output
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        self.view = WKWebView(frame: NSRect(x: 0, y: 0, width: 640, height: 320), configuration: configuration)
        self.window = NSWindow(contentRect: self.view.bounds, styleMask: [.titled], backing: .buffered, defer: false)
        super.init()
        self.view.navigationDelegate = self
        self.window.contentView = self.view
        self.window.title = "Dashboard proof infrastructure canary"
        self.window.orderFrontRegardless()
        self.view.loadHTMLString("""
        <!doctype html><html><body style="margin:0;background:#173b52;color:white;font:24px system-ui;padding:32px">
        <h1>Native WebKit capture works</h1><p>Synthetic runner canary for issue 216163.</p>
        </body></html>
        """, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("document.body.innerText") { value, error in
            guard error == nil, let text = value as? String, text.contains("Native WebKit capture works") else {
                print("FAIL: synthetic document did not render")
                exit(1)
            }
            webView.takeSnapshot(with: nil) { image, error in
                guard error == nil, let image, let tiff = image.tiffRepresentation,
                      let bitmap = NSBitmapImageRep(data: tiff), bitmap.pixelsWide >= 640,
                      bitmap.pixelsHigh >= 320, let png = bitmap.representation(using: .png, properties: [:]),
                      png.count > 1000 else {
                    print("FAIL: native WebKit snapshot is unavailable")
                    exit(1)
                }
                do {
                    try png.write(to: self.output)
                    print("PASS: rendered fixture and wrote \(bitmap.pixelsWide)x\(bitmap.pixelsHigh) PNG (\(png.count) bytes)")
                    exit(0)
                } catch {
                    print("FAIL: could not write canary PNG: \(error)")
                    exit(1)
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        print("FAIL: synthetic navigation failed: \(error)")
        exit(1)
    }
}

@main
@MainActor
struct Runner {
    static func main() {
        precondition(CommandLine.arguments.count == 2)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let canary = RenderCanary(output: URL(fileURLWithPath: CommandLine.arguments[1]))
        withExtendedLifetime(canary) {
            Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { _ in
                print("FAIL: native rendering timed out after 30 seconds")
                exit(1)
            }
            app.run()
        }
    }
}
