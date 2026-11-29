import AppKit
import WebKit

let relayURL = URL(string: ProcessInfo.processInfo.environment["LLMWIDGET_RELAY_URL"] ?? "http://127.0.0.1:8771/")!
let credentialsPath = NSHomeDirectory() + "/JibDori/state/llm-usage-phone/credentials.json"
let tokenStorageKey = "llm-usage.reader-token"  // sessionStorage key used by phone/web/app.js
let defaultSize = NSSize(width: 400, height: 844)

func log(_ message: String) {
    let f = DateFormatter()
    f.timeZone = TimeZone(identifier: "Asia/Seoul")
    f.dateFormat = "yyyy-MM-dd HH:mm:ss"
    print("\(f.string(from: Date())) KST \(message)")
    fflush(stdout)
}

func readerToken() -> String? {
    guard let data = FileManager.default.contents(atPath: credentialsPath),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let token = obj["readToken"] as? String, !token.isEmpty else { return nil }
    return token
}

// Option+drag moves the window; the right-click menu is the only way to quit.
final class WidgetWebView: WKWebView {
    var onRefresh: (() -> Void)?
    var onReset: (() -> Void)?

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.option) {
            window?.performDrag(with: event)
        } else {
            super.mouseDown(with: event)
        }
    }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        menu.removeAllItems()
        let items: [(String, Selector)] = [
            ("새로고침", #selector(menuRefresh)),
            ("위치·크기 초기화", #selector(menuReset)),
            ("위젯 종료", #selector(menuQuit)),
        ]
        for (title, action) in items {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            menu.addItem(item)
        }
    }

    @objc private func menuRefresh() { onRefresh?() }
    @objc private func menuReset() { onReset?() }
    @objc private func menuQuit() { NSApp.terminate(nil) }
}

final class WidgetWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: WidgetWindow!
    var webView: WidgetWebView!
    var overlay: NSView!
    var relayUp: Bool? = nil
    var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let conf = WKWebViewConfiguration()
        if let token = readerToken(),
           let json = try? JSONSerialization.data(withJSONObject: [token], options: []),
           let arr = String(data: json, encoding: .utf8) {
            let js = "try{sessionStorage.setItem('\(tokenStorageKey)',\(arr)[0]);}catch(e){}"
            conf.userContentController.addUserScript(
                WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        } else {
            log("warn: readToken not available; page will ask for a key")
        }

        webView = WidgetWebView(frame: NSRect(origin: .zero, size: defaultSize), configuration: conf)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.onRefresh = { [weak self] in self?.reload() }
        webView.onReset = { [weak self] in self?.resetFrame() }
        webView.autoresizingMask = [.width, .height]

        window = WidgetWindow(contentRect: NSRect(origin: .zero, size: defaultSize),
                              styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopIconWindow)))
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        window.isReleasedWhenClosed = false
        window.contentView = webView
        window.minSize = NSSize(width: 320, height: 400)

        overlay = NSView(frame: webView.bounds)
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 0.92).cgColor
        overlay.layer?.cornerRadius = 16
        overlay.autoresizingMask = [.width, .height]
        overlay.isHidden = true
        let label = NSTextField(labelWithString: "릴레이 연결 안 됨")
        label.font = .systemFont(ofSize: 18, weight: .semibold)
        label.textColor = .white
        label.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
        ])
        webView.addSubview(overlay)

        if !window.setFrameUsingName("LLMWidget") { resetFrame() }
        window.setFrameAutosaveName("LLMWidget")
        window.orderFrontRegardless()

        reload()
        probe()
        timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in self?.probe() }
        log("started v0.1.0 relay=\(relayURL.absoluteString)")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func resetFrame() {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let h = min(defaultSize.height, screen.height - 40)
        window.setFrame(NSRect(x: screen.maxX - defaultSize.width - 20, y: screen.maxY - h - 20,
                               width: defaultSize.width, height: h), display: true)
    }

    func reload() { webView.load(URLRequest(url: relayURL, cachePolicy: .reloadIgnoringLocalCacheData)) }

    func probe() {
        var req = URLRequest(url: relayURL, timeoutInterval: 3)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            let up = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { self?.setRelay(up: up) }
        }.resume()
    }

    func setRelay(up: Bool) {
        if relayUp == up { return }
        let previous = relayUp
        relayUp = up
        overlay.isHidden = up
        log("relay \(up ? "connected" : "unreachable")")
        if up && previous != nil { reload() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        setRelay(up: false)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
