// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "APNW",
    products: [.library(name: "APNW", targets: ["APNW"])],
    dependencies: [.package(url: "https://github.com/twodayslate/app-attest.git", revision: "b684dcbc19d9a0c6827bfedfa07c3bd6b71d62c9")],
    targets: [
        .target(name: "APNW", dependencies: [.product(name: "AppAttest", package: "app-attest")]),
        .testTarget(name: "APNWTests", dependencies: ["APNW"], path: "Tests/APNWTests"),
    ]
)
