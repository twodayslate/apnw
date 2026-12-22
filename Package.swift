// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "APNW",
    products: [.library(name: "APNW", targets: ["APNW"])],
    dependencies: [.package(url: "https://github.com/twodayslate/app-attest.git", revision: "b1e73e04a88468bef9556345c7bfbcc0f966fc3a")],
    targets: [
        .target(name: "APNW", dependencies: [.product(name: "AppAttest", package: "app-attest")]),
        .testTarget(name: "APNWTests", dependencies: ["APNW"], path: "Tests/APNWTests"),
    ]
)
