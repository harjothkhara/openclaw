import Foundation
import XCTest

/// Fork-only baseline probe. Keep out of the product PR.
@MainActor
final class RoleLimitedGatewayBaselineUITests: XCTestCase {
    func testRoleLimitedOperatorStillOffersPairingAndCamera() async throws {
        self.continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        let setupCode = try XCTUnwrap(
            environment["OPENCLAW_IOS_216857_SETUP_CODE"], "Missing isolated Gateway setup code")
        XCTAssertFalse(setupCode.isEmpty, "Missing isolated Gateway setup code")
        let receiptURL = try XCTUnwrap(
            environment["OPENCLAW_IOS_216857_RECEIPT_URL"].flatMap(URL.init(string:)),
            "Missing real iOS operator hello receipt endpoint")
        XCTAssertEqual(receiptURL.scheme, "http")
        XCTAssertEqual(receiptURL.host, "127.0.0.1")
        XCTAssertEqual(receiptURL.path, "/ios-216857/operator-hello")
        XCTAssertNil(receiptURL.user)
        XCTAssertNil(receiptURL.password)
        XCTAssertNil(receiptURL.query)
        let app = XCUIApplication()
        defer { app.terminate() }
        app.resetAuthorizationStatus(for: .camera)
        self.addUIInterruptionMonitor(withDescription: "Local network access") { alert in
            let localNetwork = alert.staticTexts.matching(
                NSPredicate(format: "label CONTAINS[c] %@", "local network")).firstMatch
            guard localNetwork.exists, alert.buttons["Allow"].exists else { return false }
            alert.buttons["Allow"].tap()
            return true
        }
        app.launchArguments = [
            "--openclaw-reset-onboarding", "--openclaw-initial-tab", "chat",
            "--openclaw-initial-destination", "chat", "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
        ]
        app.launch()
        let next = app.buttons["Continue"]
        XCTAssertTrue(next.waitForExistence(timeout: 15), "step:onboarding")
        next.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.firstMatch
        let localNetwork = alert.staticTexts.matching(
            NSPredicate(format: "label CONTAINS[c] %@", "local network")).firstMatch
        if localNetwork.waitForExistence(timeout: 8) {
            let allow = alert.buttons["Allow"]
            XCTAssertTrue(allow.wait(for: \.isHittable, toEqual: true, timeout: 5), "step:local-network")
            allow.tap()
            XCTAssertTrue(alert.waitForNonExistence(timeout: 5), "step:local-network")
        }
        let manual = app.buttons["Connect Manually"]
        XCTAssertTrue(manual.waitForExistence(timeout: 10), "step:manual-entry")
        manual.tap()
        let input = app.textFields["Enter setup code"]
        XCTAssertTrue(input.waitForExistence(timeout: 5), "step:manual-entry")
        input.tap()
        input.typeText(setupCode)
        app.buttons["Apply"].tap()
        // Applying the code only stages the link; Connect starts the enrollment.
        XCTAssertTrue(app.buttons["Use Manual Setup"].waitForExistence(timeout: 10), "step:manual-entry")
        let connect = app.buttons["Connect"]
        XCTAssertTrue(connect.wait(for: \.isHittable, toEqual: true, timeout: 5), "step:connect-button")
        connect.tap()
        XCTAssertTrue(app.staticTexts["You're connected"].waitForExistence(timeout: 60),
                      "step:connected Real enrollment did not connect")
        app.buttons["Go to Chat"].tap()

        let sidebar = app.buttons["RootTabs.Sidebar.Show"]
        XCTAssertTrue(sidebar.waitForExistence(timeout: 15), "step:settings")
        sidebar.tap()
        let settings = app.buttons["RootTabs.Sidebar.GatewaySettings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 5), "step:settings")
        settings.tap()
        XCTAssertTrue(app.staticTexts["Settings.Title.gateway"].waitForExistence(timeout: 5), "step:settings")
        let pair = app.buttons["SettingsHub.PairGateway"]
        XCTAssertTrue(pair.waitForExistence(timeout: 10), "step:settings")
        for _ in 0..<4 where !pair.isHittable {
            app.swipeUp()
        }
        XCTAssertTrue(pair.isHittable, "step:settings")
        XCTAssertEqual(pair.label, "Upgrade access", "step:settings")
        XCTAssertTrue(app.staticTexts["Pair again with a full-access setup code."].exists, "step:settings")

        let wire = try await self.readReceipt(receiptURL)
        XCTAssertEqual(wire.clientId, "openclaw-ios", "step:hello-receipt")
        XCTAssertEqual(wire.role, "operator", "step:hello-receipt")
        XCTAssertFalse(wire.roleAllowsAdmin, "step:hello-receipt")
        XCTAssertEqual(Set(wire.scopes), Set(["operator.read", "operator.write"]), "step:hello-receipt")
        let attachment = XCTAttachment(
            data: try JSONEncoder().encode(wire), uniformTypeIdentifier: "public.json")
        attachment.name = "216857-operator-hello"
        attachment.lifetime = .keepAlways
        self.add(attachment)
        self.capture(app, named: "216857-upgrade-access")

        pair.tap()
        let setup = app.secureTextFields["SettingsHub.SetupCode"]
        XCTAssertTrue(setup.wait(for: \.isHittable, toEqual: true, timeout: 8), "step:settings")
        let scan = app.buttons["Scan QR"]
        XCTAssertTrue(scan.isHittable, "step:settings")
        self.capture(app, named: "216857-pair-gateway")
        scan.tap()
        let camera = springboard.alerts.containing(NSPredicate(format: "label CONTAINS[c] %@", "camera"))
            .firstMatch
        XCTAssertTrue(camera.waitForExistence(timeout: 8), "step:camera-prompt Scan QR did not request camera access")
        self.capture(springboard, named: "216857-scan-camera-prompt")
    }

    private func readReceipt(_ url: URL) async throws -> OperatorHello {
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200,
                       "step:hello-receipt No wire receipt for the simulator's admitted operator connection")
        XCTAssertEqual(response.url, url, "step:hello-receipt The loopback receipt must not redirect")
        return try JSONDecoder().decode(OperatorHello.self, from: data)
    }

    private func capture(_ app: XCUIApplication, named name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        self.add(attachment)
    }

    private struct OperatorHello: Codable {
        let clientId: String
        let role: String
        let roleAllowsAdmin: Bool
        let scopes: [String]
    }
}
