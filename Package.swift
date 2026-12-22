// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "APNW",
    products: [.library(name: "APNW", targets: ["APNW"])],
    dependencies: [.package(url: "https://github.com/twodayslate/app-attest.git", revision: "a29db8c8a8a06ec63a74ac73e66a31564d7f5254")],
    targets: [
        .target(name: "APNW", dependencies: [.product(name: "AppAttest", package: "app-attest")]),
        .testTarget(name: "APNWTests", dependencies: ["APNW"], path: "Tests/APNWTests"),
    ]
)
