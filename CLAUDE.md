# AecBot

Türkçe konuşan bir Discord botu. Tek dosyada toplanmış: `index.js`.

## Git akışı (ÖNEMLİ)

Geliştirme `claude/number-guessing-game-UpLbX` dalında yapılır, **ama sunucu
`main`'den çektiği için her değişiklik iki dala da gitmelidir.**

Her iş bitiminde sırasıyla:

```bash
git add -A && git commit -m "..."
git push -u origin claude/number-guessing-game-UpLbX
git checkout main && git merge --ff-only claude/number-guessing-game-UpLbX
git push -u origin main
git checkout claude/number-guessing-game-UpLbX
```

Fast-forward bozulursa (main ileri gitmişse) feature dalını `main` üzerine
rebase et, sonra tekrar dene. Merge commit üretme.

Geçmişte bu adım atlandığı için 32 commit `main`'e hiç ulaşmamış ve bot
aylarca eski kodla çalışmıştı — bu yüzden `main` push'u opsiyonel değil.

## Dağıtım

Hetzner'da PM2 ile çalışıyor. Kullanıcı sunucuda `~/update.sh` çalıştırır;
script `main`'den pull yapıp botu yeniden başlatır.

Bilinen tuzaklar:
- Sunucuda takip edilmeyen `package-lock.json` varsa pull çakışır.
  Çözüm: `rm /root/AecBot/package-lock.json && ~/update.sh`
- Yeni bir npm paketi eklendiyse `update.sh` içinde `npm install` yoksa
  elle çalıştırılmalı, yoksa bot açılışta patlar.
- `canvas` sistem kütüphaneleri ister (`apt-get install` gerekebilir).

## Kalıcılık

Upstash Redis. Kayıtlı anahtarlar: `inventory`, `birthdays`,
`guildConfig`, `seedMemory`, `roleMenus`, `bdaySent`.

Eski `economy` anahtarı artık okunmuyor (ekonomi kaldırıldı); Redis'te
kalmış olabilir, zararsız.

Yazma işlemleri debounce'lu (`saveInventory`, `saveGuildConfig` vb.) —
doğrudan `redisSet` çağırmak yerine bu yardımcıları kullan.

## Yapı notları

- **Markov**: trigram. Anahtar `"kelime1 kelime2"`, değer `[kelime3, ...]`.
  Seed sunucu geçmişinden çekilir; 5 dakikalık pencerede aynı kişinin
  ardışık mesajları tek mesaj sayılır.
- **Görsel komutlar** (`/çark`, `/kasa`): `canvas` + `gif-encoder-2` ile
  animasyonlu GIF üretir. MP4 kullanma — Discord'da kendiliğinden oynamıyor.
  Emoji için `NotoColorEmoji` fontu kayıtlı, ama sunucuda font olmayabilir:
  `registerFont` her zaman `fs.existsSync` + `try/catch` arkasında kalmalı,
  yoksa bot açılışta çöker (bir kez başımıza geldi).
- **Kasa açma**: bedava ve sınırsız. `generateCaseGif` CS2'deki gibi yatay
  kayan şerit çizer; kazanan item şeritte sabit `CASE_WIN_INDEX`'te durur,
  kaydırma miktarı ona göre hesaplanır. Çıkan her item envantere gider.
  Bıçak/eldiven (`knife`) şeritte altın madalya olarak gizli geçer; çıkarsa
  `drawRareReveal` sahnesi oynar. Sonuç metni animasyon bitince yazılır.
- **Skin görselleri**: `skin-images.json` (skin adı → Steam CDN URL) repoda
  duruyor ve kasalardaki tüm skinleri kapsıyor.
  Görseller ilk kasa açılışında indirilip küçültülerek `.skin-cache/`
  altına yazılır (kasa başına ~1 MB, ilk sefer ~2 sn, sonrası ~20 ms).
  İndirme başarısız olursa yazılı karta düşer — kasa açma hiçbir durumda
  bu yüzden bozulmamalı. `community.akamai.steamstatic.com` erişimi gerekir.
  `CASES` ve bu JSON, ByMykel/CSGO-API `crates.json` verisinden üretildi;
  yeni kasa eklerken isimleri oradan al, elle uydurma.
- **Kelime oyunu**: kelimeler önce `turkish-words.txt` (TDK'dan derlenmiş,
  ~61 bin, düzeltme işareti kaldırılmış) içinde aranır, yoksa canlı TDK'ya
  sorulur. TDK'ya ulaşılamazsa kelime reddedilir; hata durumunda kabul etme.
- **Ekonomi yok**: coin, bahis ve blackjack kaldırıldı. Yeni özellik
  eklerken coin varsayma.
- **Müzik**: yt-dlp → play-dl → SoundCloud sırasıyla fallback'li.
  Spotify linkleri isim aramaya çevrilir (doğrudan stream mümkün değil).

## Dil

Kullanıcıya dönük tüm metinler Türkçe ve küçük harf ağırlıklı, samimi bir
tonda. Yeni komut eklerken mevcut mesajların üslubunu taklit et.
