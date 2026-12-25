// Run with the helper's drawing code, without launching it or asking for macOS permissions.
// cat src/computer/helper.swift test/computer-outline.swift | xcrun swift -D CAVVY_HELPER_TEST -
let window = CGRect(x: 0, y: 0, width: 600, height: 400)
func stroke(_ sheets: [Marks.Sheet]) -> (CGFloat, CGFloat) -> Bool {
    let path = Marks.perimeter(window, [16, 16, 16, 16], sheets, height: window.height)
    let ink = path.copy(strokingWithWidth: 3, lineCap: .butt, lineJoin: .miter, miterLimit: 10)
    return { x, y in ink.contains(CGPoint(x: x + Marks.margin, y: window.height - y + Marks.margin)) }
}

let tall = stroke([Marks.Sheet(window: 1, frame: CGRect(x: 100, y: 50, width: 400, height: 550), radius: 16)])
precondition(tall(50, 400) && tall(550, 400))
precondition(!tall(300, 400), "The window edge crosses the sheet")
precondition(!tall(300, 50), "The sheet has an interior edge")
precondition(tall(100, 500) && tall(500, 500) && tall(300, 600))
precondition(!tall(50, 600) && !tall(100, 600), "The outline misses the inset or rounded corner")

let wide = stroke([Marks.Sheet(window: 2, frame: CGRect(x: -50, y: 50, width: 700, height: 200), radius: 16)])
precondition(wide(-50, 150) && wide(650, 150))
precondition(!wide(0, 150) && !wide(600, 150))

let plain = stroke([])
precondition(plain(300, 400) && !plain(300, 600))
