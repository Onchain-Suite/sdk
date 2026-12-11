// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "OnchainSuite",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "OnchainSuite", targets: ["OnchainSuite"]),
    ],
    targets: [
        .target(name: "OnchainSuite", path: "Sources/OnchainSuite"),
        .testTarget(
            name: "OnchainSuiteTests",
            dependencies: ["OnchainSuite"],
            path: "Tests/OnchainSuiteTests"
        ),
        // Live check against a real API (staging). Not part of the library.
        .executableTarget(
            name: "onchainsuite-live-check",
            dependencies: ["OnchainSuite"],
            path: "Examples/LiveCheck"
        ),
    ]
)
