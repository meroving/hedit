# The Homebrew cask for meroving/homebrew-tap (Casks/hedit.rb). scripts/cask.sh fills in the
# version and checksum of a release's .dmg.
cask "hedit" do
  version "__VERSION__"
  sha256 "__SHA256__"

  url "https://github.com/meroving/hedit/releases/download/v#{version}/hedit-#{version}.dmg"
  name "hedit"
  desc "Fix AI-generated HTML documents in place, saving minimal patches"
  homepage "https://github.com/meroving/hedit"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :ventura"

  app "hedit.app"

  zap trash: [
    "~/Library/Caches/app.hedit.hedit",
    "~/Library/WebKit/app.hedit.hedit",
  ]
end
