<div align="center">

# Lattice

**Sunucunun belirleyici olduğu, yalnızca eklemeli bir işlem günlüğü üzerine kurulu gerçek zamanlı ortak zihin haritaları: arkada Django ve Channels, önde bir Angular SVG düzenleyicisi; performans bütçeleri ve güvenlik kontrol listesi testlerle zorunlu tutulur.**

[English](README.md) | Türkçe

[![ci](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![backend-lint](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=backend-lint&label=backend-lint)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![backend-test](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=backend-test&label=backend-test)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![frontend-lint](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=frontend-lint&label=frontend-lint)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![frontend-test](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=frontend-test&label=frontend-test)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![contracts-diff](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=contracts-diff&label=contracts-diff)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![e2e](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=e2e&label=e2e)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![edge](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=edge&label=edge)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![e2e-fullstack](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=e2e-fullstack&label=e2e-fullstack)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![bench](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=bench&label=bench)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![prod-smoke](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=prod-smoke&label=prod-smoke)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![audit](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=audit&label=audit)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![images](https://img.shields.io/github/check-runs/ayberkaarda/lattice/main?nameFilter=images&label=images)](https://github.com/ayberkaarda/lattice/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/presence-light.png" alt="Aynı haritada ikinci bir kullanıcıyla Lattice harita düzenleyicisi: avatar rozeti, ad etiketli canlı imleci ve seçtiği düğümün çevresindeki çerçeve" width="900">

</div>

**Göz atmaya değer:**

- **İşlem günlüğü üzerinde ortak çalışma.** Her düzenleme, dayandığı satır sürümünü belirten bir işlemdir. Sunucu işlemi harita kilidi altında uygular ya da güncel durumla birlikte reddeder, harita başına tutulan günlüğe ekler ve commit sırasıyla yayınlar; istemciler onaylanmamış değişikliklerini saklar ve kanonik durumun üzerine yeniden uygular (reddedilince yeniden temellendirme, rebase). Bkz. [ADR 0011](docs/adr/0011-server-authoritative-concurrency.md) ve [docs/architecture.md](docs/architecture.md).
- **İptal açık soketlere ulaşır.** Bir üyeyi çıkarmak, rol değiştirmek, oturumu kapatmak, parola değiştirmek ya da bir haritayı arşivlemek ilgili WebSocket'leri kapatır veya yetkisini düşürür; yetki, gelen ve giden çerçevelerden önce yeniden okunur ([ADR 0015](docs/adr/0015-realtime-tickets-and-revocation.md)).
- **REST ve WebSocket için tek hız sınırı.** İşlem gönderimleri, geri alma ve yineleme, hangi kanalı kullanırlarsa kullansınlar kullanıcı başına tek bir atomik Redis jeton kovasından tüketir ([ADR 0016](docs/adr/0016-shared-token-bucket.md)).
- **Özellik tabanlı testler.** Schemathesis, `contracts/openapi.yaml`'dan istekler üretir ve her yanıtı aynı belgeye göre denetler; Hypothesis durum makineleri uzun rastgele işlem dizileri uygular (tek çalıştırmada 500'den fazla) ve saklanan ters işlemler katlandığında özgün içeriğin geri geldiğini denetler.
- **Varsayılan değil, ölçülen bütçeler.** Anlık görüntü, gönderimden onaya ve yayın gecikmesi, yerleşim süresi ve paket boyutunun CI'ın zorunlu tuttuğu bütçeleri vardır ([docs/performance.md](docs/performance.md)).
- **Testlerle desteklenen bir güvenlik kontrol listesi.** [docs/security-checklist.md](docs/security-checklist.md) dosyasındaki her madde, onu kanıtlayan testleri veya CI adımlarını adlandırır; buna CI'da üretim ortamıyla yapılan bir yedekleme ve geri yükleme turu da dahildir. Kodun özgün şartnameden ayrıldığı birkaç nokta [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)'de kayıtlıdır.

## Özellikler

- **Gerçek zamanlı ortak çalışma.** Bir haritadaki herkes, kimliği doğrulanmış bir WebSocket üzerinden haritayı aynı anda düzenler. Diğer kişiler avatar rozetleri, ad etiketli canlı imleçler ve seçtikleri ya da düzenledikleri düğümlerin çevresinde birer çerçeve olarak görünür.
- **Sunucunun belirleyici olduğu işlem günlüğü.** Harita içeriği yalnızca harita başına tutulan, yalnızca eklemeli bir işlem günlüğüyle değişir (oluşturma, düzenleme, taşıma, silme, bağlantılar, ayarlar): alan başına iyimser eşzamanlılık, idempotent gönderim, commit sırasıyla yayın, bir boşluktan sonra yakalama (catch-up) ve anlık görüntüden (snapshot) yükleme.
- **Günlükten geri alma ve yineleme.** Her üye kendi son değişikliklerini geri alır ve yineler; geri alma, geçmişi yeniden yazmak yerine ters işlemi günlüğe ekler.
- **SVG harita düzenleyicisi.** Ağaç ve radyal yerleşimler, yerinde düzenleme, her eylem için klavye kısayolları, dalları sürükleyip bırakarak taşıma, etiketli çapraz bağlantılar ve büyük haritalar için görünmeyenleri ayıklama (culling) ile ayrıntı düzeyi (level of detail).
- **Komut paleti ve ana hat.** Ctrl/Cmd+K bir düğümü bulur ve ortaya getirir, yol üzerindeki katlanmış dalları açar. Erişilebilir bir ana hat ağacı (outline), haritayı klavye ve ekran okuyucu kullanıcıları için yansıtır.
- **Geçmiş.** Değişiklik günlüğü en yeniden başlayarak kişiye ve dakikaya göre gruplanır; bir kayıt seçildiğinde dokunduğu düğümler vurgulanır.
- **Dışa aktarma.** PNG, geçerli görünümden tamamen tarayıcıda çizilir; Markdown ve JSON, sunucuda tutarlı tek bir anlık görüntüden üretilir.
- **Çalışma alanları ve roller.** Sahip (owner), düzenleyici (editor) ve izleyici (viewer) rolleri, tek kullanımlık jetonu URL parçasında (fragment) kalan e-posta davetleri ve her üye ile düğüm için özel bir katlanmış durum. Haritalar oluşturulabilir, yeniden adlandırılabilir, arşivlenebilir, çoğaltılabilir ve aranabilir.
- **Hesaplar.** Doğrulama ve parola sıfırlama içeren e-posta ve parola girişi, Argon2 ile özetleme, yalnızca bellekte tutulan bir erişim jetonu ve her kullanımda yenilenen bir `__Host-` yenileme çerezi.
- **Erişilebilir açık ve koyu tema** (sistemi izler ya da sabitlenmiş seçimi kullanır), telefondan masaüstüne çalışan bir yerleşim ve sayfalarla düzenleyicinin her iki temada axe ile denetlenmesi.
- **Ölçülen performans bütçeleri.** Anlık görüntü, gönderimden onaya (submit-to-ack) ve yayın gecikmesi, 5 000 düğümün yerleşim süresi ve ilk paket boyutu ölçülür ve CI'da zorunlu tutulur. Bkz. [docs/performance.md](docs/performance.md).

## Mimari

```mermaid
flowchart LR
    Browser["Tarayıcı<br/>Angular SPA"] -->|"HTTPS: uygulama, /api, /ws"| Edge["edge<br/>nginx: TLS, CSP"]
    Edge -->|"/api, /healthz, /readyz"| Backend["backend<br/>Django + Channels<br/>Uvicorn üzerinde (ASGI)"]
    Edge -->|"WebSocket /ws/maps/..."| Backend
    Backend --> PG[("PostgreSQL 19")]
    Backend <-->|"kanal katmanı, varlık bilgisi,<br/>biletler, hız sınırları"| Redis[("Redis 8")]
    Backend -->|"görevler, commit sonrası"| Redis
    Beat["beat<br/>Celery zamanlayıcısı"] -->|"saatlik temizlik"| Redis
    Redis -->|"görevler"| Worker["worker<br/>Celery"]
    Worker --> PG
    Worker -->|"SMTP"| Mail["E-posta sunucusu<br/>(yerelde Mailpit)"]
```

1. Tarayıcı REST üzerinden oturum açar. Erişim jetonu yalnızca bellekte tutulur; yenileme jetonu her kullanımda yenilenen, `HttpOnly` bir `__Host-lattice_rt` çerezidir.
2. Düzenleyici haritayı tutarlı tek bir anlık görüntüden yükler, 30 saniyelik tek kullanımlık bir bilet (ticket) ister ve harita WebSocket'ini açar. Sunucu `Origin` başlığını denetler, bileti tüketir ve üyeliği, rolü, oturumu ve arşiv durumunu PostgreSQL'den yeniden okur.
3. Her düzenleme; bir istemci kimliği, bir sıra numarası ve dayandığı satır sürümüyle birlikte bir işlem olarak gönderilir. Sunucu işlemi harita kilidi altında uygular, rolü ve sınırları denetler, günlüğe ekler ve harita sürümünü ilerletir.
4. İşlem (transaction) commit edildikten sonra kanonik işlem, her üyenin soketine commit sırasıyla yayınlanır. İstemciler bekleyen değişikliklerini bunun üzerine yeniden uygular; sıradaki bir boşluk `GET maps/{map_id}/operations/?since=` ile yakalamayı başlatır.
5. Varlık bilgisi (imleç, seçim, düzenleme) bağlantı başına Redis'te 30 saniyelik bir süre sonuyla tutulur ve diğer soketlere iletilir.
6. E-postalar (doğrulama, parola sıfırlama, davetler) çevreleyen işlem commit edildikten sonra Celery worker'ı için kuyruğa alınır; beat zamanlayıcısı süresi dolmuş jetonları, oturumları ve davetleri her saat temizler.

Geliştirme ortamında edge'in yerini Angular geliştirme sunucusu alır ve `/api`, `/ws`, `/healthz` ile `/readyz` isteklerini arka uca iletir. Bileşenler, veri modeli, kilit sırası, gerçek zamanlı protokol ve düzenleyicinin iç yapısı [docs/architecture.md](docs/architecture.md) dosyasında, bunların ardındaki kararlar [docs/adr/](docs/adr/) klasöründe anlatılır (İngilizce). REST API `contracts/openapi.yaml`, işlem protokolü `contracts/ws-protocol.md` ile tanımlanır; JSON Şemaları `contracts/shared-types/` altındadır.

### Bir bakışta API

Bütün yollar `/api/v1/` altındadır ve bir bearer erişim jetonu gerektirir (hesap ve çalışma alanı uç noktaları dahil tam liste için bkz. `docs/architecture.md`).

| Uç nokta | Amaç |
| --- | --- |
| `GET`, `POST workspaces/{slug}/maps/` | Bir çalışma alanının haritalarını listeleme (`search`, `archived`, `ordering`), harita oluşturma |
| `GET`, `PATCH maps/{map_id}/` | Bir haritayı okuma, yeniden adlandırma |
| `POST maps/{map_id}/archive/`, `POST maps/{map_id}/unarchive/` | Bir haritayı arşivleme ve geri getirme (sahipler) |
| `POST maps/{map_id}/duplicate/` | Canlı içeriği yeni bir haritaya kopyalama |
| `GET maps/{map_id}/snapshot/` | Sürümü, ayarları, canlı düğümleri ve bağlantıları tutarlı tek bir durumdan yükleme |
| `POST maps/{map_id}/operations/` | Bir işlem gönderme |
| `GET maps/{map_id}/operations/?since=` veya `?before=` | Bir boşluktan sonra yakalama ya da geçmişte sayfa sayfa gezinme |
| `POST maps/{map_id}/undo/`, `POST maps/{map_id}/redo/` | Çağıranın son işlemini geri alma veya yineleme |
| `GET maps/{map_id}/export/?kind=markdown` veya `?kind=json` | Haritayı indirme |
| `GET maps/{map_id}/view-state/`, `PUT`, `DELETE maps/{map_id}/view-state/nodes/{node_id}/` | Çağıranın kendine özel katlanmış düğümleri |
| `POST realtime/tickets/` | Bir üyenin harita WebSocket'i için kısa ömürlü bilet verme |

WebSocket uç noktası `/ws/maps/{map_id}/?ticket=...` adresidir; işlem gönderimlerini, onayları, yayınları, varlık bilgisini ve yetki yenilemeyi taşır. Mesaj sözleşmesi için bkz. `contracts/ws-protocol.md`.

## Ekran görüntüleri

Aşağıdakilerin tamamı, `uv run tasks.py seed` demo verisiyle çalışan yerel geliştirme ortamından başsız (headless) Chromium ile alınmıştır. Geçmiş, varlık bilgisi ve çalışma alanı listesinde gösterecek bir şey olsun diye ardından REST API üzerinden iki demo hesabıyla birkaç düzenleme ve iki ek çalışma alanı eklenmiştir.

### Giriş

| Açık | Koyu |
|---|---|
| ![Giriş, açık](docs/images/sign-in-light.png) | ![Giriş, koyu](docs/images/sign-in-dark.png) |

### Çalışma alanları

| Açık | Koyu |
|---|---|
| ![Çalışma alanları, açık](docs/images/workspaces-light.png) | ![Çalışma alanları, koyu](docs/images/workspaces-dark.png) |

### Çalışma alanı özeti ve harita listesi

| Açık | Koyu |
|---|---|
| ![Haritalarıyla çalışma alanı özeti, açık](docs/images/map-list-light.png) | ![Haritalarıyla çalışma alanı özeti, koyu](docs/images/map-list-dark.png) |

### Düzenleyici, radyal yerleşim

| Açık | Koyu |
|---|---|
| ![Radyal yerleşimde düzenleyici, açık](docs/images/editor-radial-light.png) | ![Radyal yerleşimde düzenleyici, koyu](docs/images/editor-radial-dark.png) |

### Düzenleyici, ağaç yerleşimi

| Açık | Koyu |
|---|---|
| ![Ağaç yerleşiminde düzenleyici, açık](docs/images/editor-tree-light.png) | ![Ağaç yerleşiminde düzenleyici, koyu](docs/images/editor-tree-dark.png) |

### Canlı varlık bilgisi

İkinci bir hesap aynı haritayı kendi tarayıcısında açmış durumda: avatar rozeti, ad etiketli imleci ve seçtiği düğümün çevresindeki çerçeve görünüyor.

| Açık | Koyu |
|---|---|
| ![İkinci kullanıcının varlık bilgisi, açık](docs/images/presence-light.png) | ![İkinci kullanıcının varlık bilgisi, koyu](docs/images/presence-dark.png) |

### Ana hat

Ana hat, görünen her düğümün erişilebilir bir ağacıdır. Klavye odağı içine girene kadar görünmez kalır.

| Açık | Koyu |
|---|---|
| ![Harita ana hattı, açık](docs/images/outline-light.png) | ![Harita ana hattı, koyu](docs/images/outline-dark.png) |

### Komut paleti

| Açık | Koyu |
|---|---|
| ![Düğüm arayan komut paleti, açık](docs/images/command-palette-light.png) | ![Düğüm arayan komut paleti, koyu](docs/images/command-palette-dark.png) |

### Geçmiş

| Açık | Koyu |
|---|---|
| ![Geçmiş paneli, açık](docs/images/history-light.png) | ![Geçmiş paneli, koyu](docs/images/history-dark.png) |

### Dışa aktarma

| Açık | Koyu |
|---|---|
| ![Dışa aktarma penceresi, açık](docs/images/export-light.png) | ![Dışa aktarma penceresi, koyu](docs/images/export-dark.png) |

### Mobil

| Harita listesi, açık | Harita listesi, koyu | Düzenleyici, açık | Düzenleyici, koyu |
|---|---|---|---|
| <img src="docs/images/mobile-map-list-light.png" alt="Mobil harita listesi, açık" width="200"> | <img src="docs/images/mobile-map-list-dark.png" alt="Mobil harita listesi, koyu" width="200"> | <img src="docs/images/mobile-editor-light.png" alt="Mobil düzenleyici, açık" width="200"> | <img src="docs/images/mobile-editor-dark.png" alt="Mobil düzenleyici, koyu" width="200"> |

## Teknoloji yığını

| Bileşen | Yol | Yığın |
|---|---|---|
| backend | [`backend`](backend) | Python 3.14.10, Django 6.1.3, Django REST framework 3.18.3, channels-redis ile Channels 4.3.2, Uvicorn 0.54.0, Celery 5.7.0, Simple JWT 5.5.1, drf-spectacular 0.30.0, psycopg 3.3.9, Pydantic 2.14 ve pydantic-settings, structlog, uv |
| frontend | [`frontend`](frontend) | Angular 22.3.0 (bağımsız bileşenler, sinyaller), `@angular/cdk` ve `@angular/aria`, `@ngrx/signals` 22.0.1, RxJS 7.8.2, TypeScript 6.0.3, Vitest 5.1.2, Playwright 1.65.1, `@axe-core/playwright` 4.14.1 |
| edge | [`deploy/nginx`](deploy/nginx), [`frontend/Dockerfile`](frontend/Dockerfile) | Üretim derlemesini sunan nginx 1.30.8, TLS, istek başına nonce içeren bir CSP |
| codegen | [`tools/codegen`](tools/codegen) | TypeScript 5.9.3, openapi-typescript 7.13.0 |
| contracts | [`contracts`](contracts) | Arka uçtan üretilen OpenAPI 3.1, WebSocket protokolü, işlemlerin ve harita durumunun JSON Şemaları |
| services | [`compose.yaml`](compose.yaml), [`compose.test.yaml`](compose.test.yaml) | Docker Compose, PostgreSQL 19.0, Redis 8.12.0, Mailpit 1.34.0 |
| tooling | [`tasks.py`](tasks.py) | `uv` ile çalışan görev çalıştırıcı (yalnızca standart kütüphane), Ruff 0.17.6, mypy 2.4.1 (strict), pytest 9.2.0, Hypothesis, Schemathesis 4.34.2, ESLint 10, Prettier 3.10 |
| CI | [`.github/workflows`](.github/workflows) | GitHub Actions: on iki işli tek bir `ci` iş akışı, commit SHA'sıyla sabitlenmiş action'lar, gecelik bağımlılık denetimi |

## Hızlı başlangıç

Lattice yerelde, servisler için Docker Compose ve uygulama için Angular geliştirme sunucusuyla çalışır. `compose.prod.yaml` ile üretimde çalıştırma, yedekleme, geri yükleme ve geri dönüş [docs/operations.md](docs/operations.md) dosyasında anlatılır (İngilizce). Üretim ve test ortamları edge'e ayrı bir Docker ağında sabit bir adres verir (varsayılan `172.31.240.0/29`); bu alt ağ ana makinenizdeki bir ağla çakışırsa `LATTICE_EDGE_SUBNET`, `LATTICE_EDGE_IP_RANGE` ve `LATTICE_EDGE_ADDRESS` değişkenlerini ayarlayın.

**Gereksinimler:**

- Python **3.14.10** ve `uv`.
- npm **11.20.0** ile gelen Node.js **26.13.1**.
- Geliştirme servisleri ve arka uç konteyneri için Docker Compose eklentili Docker.

Görev çalıştırıcı Node/npm'i `PATH` üzerinden ya da `LATTICE_NODE_DIR` ile belirtilen dizinden kullanabilir.

**Demo verisiyle tek komut:**

```sh
uv run tasks.py demo
```

Geliştirme ortamını derleyip başlatır, demo hesaplarını, çalışma alanını ve haritaları backend konteynerinin içinde oluşturur (`.env` gerekmez), uygulama adresini ve demo girişlerini yazar, ardından Ctrl+C'ye basana kadar uygulamayı http://localhost:4200 adresinde sunar. Ortam sonrasında çalışmaya devam eder; `uv run tasks.py down` ile durdurun. `--no-serve` demo verisini oluşturduktan sonra durur. Demo parolası herkese açıktır, bu yüzden yalnızca yerel kullanım içindir.

Aynısı, adım adım:

**1. `.env` dosyasını oluşturun.** `.env.example` dosyasını depo kökünde `.env` olarak kopyalayın, gerekirse değerleri makinenize göre düzenleyin.

```sh
cp .env.example .env              # Windows PowerShell: Copy-Item .env.example .env
```

**2. Geliştirme ortamını başlatın:** PostgreSQL, Redis, Mailpit ve `backend/Dockerfile` ile derlenen uygulama servisleri. Bunlar `migrate` (migration'ları bir kez uygular ve çıkar), `backend` (API), `worker` (e-posta gönderen Celery worker'ı) ve `beat`'tir (süresi dolmuş jetonları, oturumları ve davetleri saatlik temizleyen Celery zamanlayıcısı). backend, worker ve beat, `migrate` bitene kadar bekler.

```sh
uv run tasks.py up
# görev çalıştırıcı olmadan:
docker compose -f compose.yaml --profile app up --detach --wait --build
```

**3. Angular geliştirme sunucusunu** başka bir terminalde başlatın. Bağımlılıkları önce bir kez kurun:

```sh
cd frontend
npm ci
npm run start
```

**4. Uygulamayı açın:** http://localhost:4200. Geliştirme sunucusu `/api` isteklerini 8000 portundaki arka uca iletir, böylece uygulama ve API aynı origin'i paylaşır; bir hesap açın, ardından doğrulama e-postasını Mailpit'te (http://localhost:8025) okuyup bağlantısını izleyin. Yenileme çerezi `__Host-` önekli ve `Secure`'dur; tarayıcılar bunu `localhost` üzerinde kabul eder. Yalnızca düz `http://` kullanan başka bir ana bilgisayar için `LATTICE_DEV_INSECURE_COOKIE=true` ayarlayın.

**5. İsteğe bağlı: demo verisini yükleyin** (üç demo hesabı, `demo` çalışma alanı ve haritaları; bkz. [Demo verisi](#demo-verisi-yalnızca-yerel-kullanım)).

```sh
uv run tasks.py seed
# görev çalıştırıcı olmadan (manage.py varsayılan olarak geliştirme ayarlarını kullanır ve .env dosyasını okur):
cd backend
uv run python manage.py seed_demo
```

**6. Durdurun.**

```sh
uv run tasks.py down
# veya: docker compose -f compose.yaml --profile app down --remove-orphans     (veri birimlerini de silmek için --volumes ekleyin)
```

Depodaki görev çalıştırıcıyla bir görevi `uv run tasks.py <hedef>` olarak çalıştırın. Kullanılabilir hedefler `up`, `down`, `migrate`, `lint`, `typecheck`, `test`, `e2e`, `edge`, `e2e-fullstack`, `seed`, `demo`, `bench`, `openapi` ve üretim ortamı için `backup`, `restore` ile `prod-smoke`'tur; `uv run tasks.py --help` ve `uv run tasks.py <hedef> --help` bunları açıklar. Yalnızca PostgreSQL, Redis ve Mailpit'i başlatmak için `uv run tasks.py up --deps-only` kullanın. `uv run tasks.py migrate`, migration'ları ana makineden geliştirme veritabanına uygular (veritabanının çalışıyor olması ve `.env`'in ona işaret etmesi gerekir). Ortamı `uv run tasks.py down` ile durdurun; veri birimlerini de silmek için `--volumes` ekleyin.

### Windows notları

- Makefile yoktur: `tasks.py` tek giriş noktasıdır ve PowerShell'de, Git Bash'te, Linux ve macOS'ta aynı şekilde çalışır. `npm.cmd` dosyasını `PATH` üzerinden kendisi bulur.
- Node.js bir sürüm yöneticisiyle kurulduysa ve `PATH` üzerinde değilse, `LATTICE_NODE_DIR` değişkenini `node` ve `npm`'in bulunduğu dizine yönlendirin (`.env` içinde ya da tek bir kabuk için PowerShell'de `$env:LATTICE_NODE_DIR = "..."` ile).
- Yerel bir PostgreSQL çoğu zaman 5432 portunu tutar. [Portlar](#portlar) bölümünde anlatıldığı gibi `.env` içinde `LATTICE_DB_PORT` değişkenini (ve `LATTICE_DATABASE_URL` içindeki portu) ayarlayın.
- Windows ana makinesinde kıyaslamalar Linux'a göre daha yavaş çalışır: veritabanı ve Redis, Docker Desktop'ın port yönlendirmesinin arkasındadır ve asyncio zamanlayıcıları kabadır; bkz. [docs/performance.md](docs/performance.md).

## Test ve kalite kapıları

| Katman | Komut (depo kökünden) | Notlar |
|---|---|---|
| lint | `uv run tasks.py lint` | Arka uçta Ruff lint ve biçim denetimi, ön uçta ESLint ve Prettier denetimi |
| tipler | `uv run tasks.py typecheck` | Arka uçta mypy (strict), ön uç ve codegen tip denetimleri |
| birim ve entegrasyon | `uv run tasks.py test` | %90 kapsam eşiğiyle arka uç pytest (Hypothesis durum makineleri, `contracts/openapi.yaml`'a karşı Schemathesis, `backend/tests/security/` altındaki güvenlik denetimleri), jsdom'da ve başsız Chromium'da ön uç Vitest, codegen testleri; test servislerini gerektirir |
| tarayıcı, sahte arka uç | `uv run tasks.py e2e` | Angular geliştirme sunucusu ve sahte (stub) bir arka uca karşı başsız Chromium; Docker gerekmez |
| edge | `uv run tasks.py edge` | nginx edge üzerinden yönlendirme, başlıklar, CSP, gövde sınırı ve bir hesap akışı, ardından başsız Chromium'da CSP ihlali denetimi |
| tam yığın | `uv run tasks.py e2e-fullstack [filtreler]` | Mailpit'ten gerçek e-postayla HTTPS edge üzerinden Playwright: hesaplar, çalışma alanları, iki kullanıcılı ortak çalışma, klavye kullanımı, sürükleme ve bağlantılar, palet, dışa aktarma, kare süresi, açık ve koyu temada axe denetimleri |
| bütçeler | `uv run tasks.py bench` | Yerleşim kıyaslaması, ilk paket denetimi ve sunucu kıyaslaması; her biri bütçesi aşıldığında başarısız olur, bkz. [docs/performance.md](docs/performance.md) |
| sözleşmeler | `uv run tasks.py openapi` | OpenAPI şemasını, paylaşılan JSON Şemalarını ve üretilen TypeScript'i yeniden üretir; sapma olursa CI başarısız olur |

`frontend/` içinde `npm run test:browser`, Vitest tarayıcı modu takımını başsız Chromium'da çalıştırır (canvas metin ölçümü, PNG dışa aktarma; `uv run tasks.py test` bunu da çalıştırır), `npm run bench` ise yerleşim kıyaslamalarını çalıştırır. `uv run tasks.py e2e`, tam yığın klasörü hariç `frontend/e2e` klasörünü kapsar; Docker servisi gerektirmez, ama tarayıcının `frontend/` içinde bir kez `npx playwright install chromium` ile kurulması gerekir. `uv run tasks.py openapi`, OpenAPI şemasını, `contracts/shared-types/` içindeki paylaşılan tip JSON Şemalarını ve üretilen TypeScript API tiplerini ve mesaj doğrulayıcılarını doğrular ve yeniden üretir; çalışan bir servis gerektirmez.

test hedefi servis başlatmaz. `compose.test.yaml` içindeki PostgreSQL ve Redis servislerinin çalışıyor olmasını bekler, örneğin:

```sh
docker compose -f compose.test.yaml up --detach --wait db redis
docker compose -f compose.test.yaml down --remove-orphans
```

İlk komut servisleri başlatır, ikincisi durdurur. Test ortamının kendi proje adı, portları ve kimlik bilgileri vardır; verisi bellekte tutulur ve durdurulunca silinir.

### HTTPS üzerinden test ortamı

`compose.test.yaml` ayrıca uygulamanın tamamını içerir: `migrate`, `backend`, `worker`, `beat` ve bir `edge` konteyneri (Angular üretim derlemesini sunan ve `/api`, `/ws`, `/healthz` ile `/readyz` isteklerini arka uca ileten nginx). Arka uç edge'in arkasında üretim ayarlarıyla çalışır, bu yüzden ortam, edge başlarken bellekte üretilen kendinden imzalı bir sertifikayla `https://localhost:58443` adresinde HTTPS üzerinden sunulur; tarayıcılar bu konuda uyarır, aşağıdaki denetimler uyarıyı yok sayar. İki hedef bu ortamı kullanır, imajları derler ve `--keep` verilmedikçe sonunda ortamı kaldırır:

- `uv run tasks.py edge`, edge üzerinden yönlendirmeyi, başlıkları, Content-Security-Policy'yi, istek gövdesi sınırını ve bir hesap akışını denetler (`deploy/nginx/check_edge.py`), ardından uygulamayı başsız Chromium'da yükler ve herhangi bir CSP ihlalinde başarısız olur (`deploy/nginx/check-csp.mjs`), son olarak sorgu dizelerinin edge günlüklerine hiç ulaşmadığını denetler (`deploy/nginx/check_edge_logs.py`).
- `uv run tasks.py e2e-fullstack [filtreler]`, `frontend/e2e/fullstack` içindeki tam yığın Playwright testlerini aynı ortama karşı, e-postaları Mailpit'ten okuyarak çalıştırır. İsteğe bağlı argümanlar Playwright test filtreleridir.

İkisi de Docker ve `frontend/` içinde bir kez `npx playwright install chromium` ile kurulmuş tarayıcı gerektirir.

### Performans bütçeleri

`uv run tasks.py bench` bütün bütçeleri çalıştırır (`--frontend-only` veya `--server-only` tek bir bölümü seçer; `--` sonrasındaki argümanlar sunucu kıyaslamasına gider). İşlem ve gerçek zamanlı kıyaslamayı tek başına `backend/` içinden `uv run python scripts/bench_operations.py --json bench.json` ile çalıştırın. Varsayılan olarak geçici PostgreSQL ve Redis konteynerleri başlatır, yerel bir veritabanına migration uygular, anlık görüntü isteklerini ve WebSocket gönderim/onay/yayın gecikmesini ölçer, sonra konteynerleri kaldırır. Bir geliştirme makinesi çalıştırmasında (Faz 4, Docker Desktop'lı Windows ana makinesi, CI değil) p95 değerleri anlık görüntü gidiş-dönüşü için 30.17 ms, sunucu tarafında WebSocket gönderimden onaya için 18.55 ms ve ikinci bir istemciye teslim için 19.77 ms idi; işlem hızı istenen 15/s'ye karşı 13.02/s oldu. Bunlar yerel ölçümlerdir ve geliştirme ortamına bağlıdır. İş yükü seçenekleri için `--help`, çalışan bir sunucuyu ölçmek için `--base-url` kullanın.

| Bütçe | Sınır | CI'da zorunlu tutulduğu yer |
|---|---|---|
| `GET maps/{map_id}/snapshot/`, 2 000 düğüm | p95 < 150 ms | `bench` işi |
| WebSocket gönderimden onaya, sunucu tarafı | p95 < 80 ms | `bench` işi |
| İkinci bir istemciye yayın | p95 < 200 ms | `bench` işi |
| 5 000 düğümün yerleşimi | p95 < 50 ms | `frontend-test` işi |
| İlk JavaScript, gzip'li | < 350 kB (son yerel derlemede 121.06 kB) | `frontend-test` işi |

Yöntem, son sayılar ve kaydırma ile yakınlaştırma sırasında kare süresinin nasıl ölçüldüğü [docs/performance.md](docs/performance.md) dosyasındadır (İngilizce).

### CI

Arka uç test yapılandırması %90 kapsam eşiğini zorunlu tutar. Ön uç denetimleri CI'da lint, biçimlendirme, tip denetimi, testler ve bir üretim derlemesini içerir. CI ayrıca migration'ları, Django dağıtım ayarlarını, üretilen sözleşme farklarını, bağımlılık denetimlerini ve konteyner yapılandırmasını/derlemelerini denetler.

Pull request'ler ve `main`'e yapılan push'lar tek bir iş akışı, `ci`, çalıştırır; işleri şunlardır: `backend-lint` (Ruff, mypy), `backend-test` (boş bir veritabanında migration'lar, kapsam eşiğiyle pytest, `makemigrations --check`, üretim ayarlarıyla `check --deploy`), `frontend-lint`, `frontend-test` (birim ve tarayıcı modu testleri, yerleşim kıyaslaması, bir üretim derlemesi ve paket bütçesi), `contracts-diff` (üretim denetimleri), `e2e` (sahte arka uca karşı uçtan uca testler), `edge` (edge denetimleri), `e2e-fullstack` (edge üzerinden tam yığın tarayıcı testleri), `bench` (test ortamının edge'i üzerinden ölçülen sunucu bütçeleri), `prod-smoke` (atılacak değerlerle derlenip denetlenen üretim ortamı, ardından yedekleme, silme ve geri yükleme turu; bkz. [docs/operations.md](docs/operations.md)), `audit` (bağımlılık denetimleri) ve `images` (Compose doğrulaması, arka uç imajı ve üretim edge imajı). Gecelik zamanlanmış çalıştırma yalnızca bağımlılık denetimlerini yürütür. Pull request'lerin birleştirilmeden önce CI'ının yeşil olması gerekir.

## Güvenlik özeti

- **Oturumlar:** yalnızca bellekte tutulan 15 dakikalık bir erişim jetonu; satır kilidi altında yenilenen, 10 saniyelik bir tolerans penceresi olan ve daha eski bir jeton yeniden oynatıldığında bütün oturumu iptal eden, `HttpOnly`, `Secure`, `SameSite=Strict` bir `__Host-lattice_rt` çerezinde 14 günlük yenileme jetonu. Çıkış, parola değişikliği ve sıfırlama anında etkili olur.
- **CSRF:** çerezle kimlik doğrulayan tek uç noktalar olan yenileme ve çıkış, izin listesindeki bir `Origin` ile `X-Lattice-CSRF` başlığını ister; geri kalan her şey bearer jetonunu kullanır.
- **Parolalar ve hesap jetonları:** Argon2, parola belirleyen her yolda Django doğrulayıcıları, yalnızca SHA-256 özetiyle saklanan tek kullanımlık doğrulama ve sıfırlama jetonları; kayıt, sıfırlama ve davette bilinen ve bilinmeyen adresler için aynı yanıt.
- **Davetler:** özetlenmiş, süresi dolan, tek kullanımlık, çalışma alanına, e-postaya ve role bağlı; bir sunucu günlüğüne hiç ulaşmasın diye URL parçasında taşınır.
- **WebSocket:** kullanıcıya, oturuma ve haritaya bağlı 30 saniyelik tek kullanımlık biletler, tam eşleşen bir `Origin` izin listesi, yenilemede ve çerçeveler gönderilmeden önce yetkinin yeniden okunması, erişim değiştiğinde soketleri kapatan iptal mekanizması ve günlüklerden gizlenen biletler.
- **Yetkilendirme ve girdi:** nesne düzeyinde denetimli ve kiracıya göre süzülmüş listelerle test edilmiş bir rol/eylem matrisi; izin listesine bağlı yazılabilir alanlar, stiller ve sıralama; REST ve WebSocket'te aynı şekilde uygulanan sınırlar ve 256 KiB istek gövdesi sınırı.
- **Hız sınırları:** girişte, kayıtta, doğrulamada, parola sıfırlamada, davetlerde, çoğaltmada, dışa aktarmada, biletlerde, işlemlerde ve varlık bilgisinde; Redis çalışmadığında kapalı kalacak şekilde (fail closed) başarısız olurlar.
- **Tarayıcı:** her yerde aynı origin ve CORS yok; edge, istek başına bir stil nonce'u içeren ve satır içi betiğe izin vermeyen sıkı bir Content-Security-Policy ile HSTS, `nosniff` ve `Referrer-Policy: no-referrer` gönderir; Django API yanıtlarında `default-src 'none'` gönderir.
- **Tedarik zinciri:** tam sürüm sabitlemeleri, kilit dosyalı kurulumlar, her pull request'te ve her gece `pip-audit` ve `npm audit`, salt okunur bir jetonla commit SHA'sıyla sabitlenmiş action'lar.

Güvenlik kontrol listesinin her maddesinin durumu, onu kanıtlayan testlerle birlikte [docs/security-checklist.md](docs/security-checklist.md) dosyasındadır (İngilizce): 23 maddenin tamamı doğrulanmıştır; 23. maddede sürümler arası geri dönüş prosedürü test edilmemiş, gözden geçirilmiştir (bkz. [Bilinen sınırlamalar](#bilinen-sınırlamalar)). 17. madde (ham SQL), şartnamenin ifadesinin ötesindeki kısa ve testlerle sabitlenmiş bir satır kilidi, zaman aşımı ve yoklama ifadeleri listesini kabul eden [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)'e dayanarak doğrulanmış sayılır.

## Proje durumu

| Faz | Kapsam | Durum |
|---|---|---|
| P0 | Temel: araçlar, `tasks.py`, geliştirme ve test Compose ortamları, CI, ayarlar ve sağlık uç noktaları | Tamamlandı |
| P1 | Hesaplar ve çalışma alanları (arka uç): oturumlar, hesap jetonları, roller, davetler, Celery, hız sınırları | Tamamlandı |
| P2 | Ön uç temeli: hesap ve çalışma alanı ekranları, arayüz kiti, API kod üretimi, CSP'li nginx edge | Tamamlandı |
| P3 | Harita ve işlem çekirdeği: sözleşmeler, kısıtlar, işlem günlüğü, geri alma ve yineleme, dışa aktarma, çoğaltma, demo verisi | Tamamlandı |
| P4 | Gerçek zamanlı: biletler, WebSocket tüketicisi, iptal, commit sıralı yayın, varlık bilgisi, hız sınırları, kıyaslama | Tamamlandı |
| P5 | Harita düzenleyicisi: store ve işlem kuyruğu, SVG tuvali, yerleşimler, kısayollar, varlık bilgisi, geçmiş, dışa aktarma | Tamamlandı |
| P6 | Sağlamlaştırma: performans bütçeleri, güvenlik kontrol listesi, Schemathesis, axe denetimleri, CI'da tam Playwright takımı | Tamamlandı |
| P7 | Yayına hazırlık: nginx ve Uvicorn worker'lı üretim Compose dosyası, test edilmiş yedekleme ve geri yükleme, belgelenmiş geri dönüş, son belgeler ve ADR'ler, bilinen sınırlamalarla son rapor | Tamamlandı |

Proje tamamlanmıştır: planın bütün fazları bitti. Üretim ortamı, yedekleme, geri yükleme ve geri dönüş [docs/operations.md](docs/operations.md) dosyasında, yayın sırasında alınan kararlar [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)'de anlatılır (İngilizce).

### Bilinen sınırlamalar

- **Sürümler arası geri dönüş test edilmedi:** yedekleme, geri yükleme ve tam tur CI'da test edilir, ama şimdiye kadar tek bir sürüm olduğu için iki gerçek şema sürümü arasında geri dönüş denenmedi; [docs/operations.md](docs/operations.md) dosyasındaki prosedür gözden geçirilmiştir, test edilmemiştir.
- **Tek sunuculu üretim:** `compose.prod.yaml` tek bir ana makinede tek PostgreSQL ve tek Redis çalıştırır; çoğaltma (replication), otomatik yük devretme ya da kesintisiz dağıtım yoktur. Yedekleri operatör alır (`uv run tasks.py backup`, elle ya da cron ile); saklama süresi ve ana makine dışına kopyalama da operatörün işidir. Bkz. [docs/operations.md](docs/operations.md).
- **Hesap devre dışı bırakma:** kullanıcının kendi hesabını devre dışı bırakabileceği bir yol ve bunun için bir arayüz yoktur; operatörler `deactivate_user` yönetim komutunu kullanır. Komut, başka etkin üyeleri olan bir çalışma alanını etkin bir sahip olmadan bırakmayı reddeder.
- **Sahipliğin devri:** sahipliği tek adımda devretme yoktur. Bir sahip, üyeler sayfasından başka bir üyeyi sahip yapar, ardından sahiplikten çekilir ya da çalışma alanından ayrılır.
- **Ayrı silmelerin geri alınması:** iki kullanıcı bir çapraz bağlantının iki ucunu siler ve her biri kendi silmesini geri alırsa düğümler geri gelir ama bağlantı silinmiş kalır, çünkü her geri alma yalnızca kendi silmesinin kaldırdığını geri getirir ([ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)).
- **Tarayıcılar ve yardımcı teknolojiler:** bütün tarayıcı testleri Chromium'da çalışır (Playwright'ın Desktop Chrome profili). Firefox ve Safari test edilmedi; erişilebilirlik gerçek ekran okuyucularla değil, axe ve klavye testleriyle denetlenir.
- **Barındırılan CI çalıştırıcılarında kare süresi:** GitHub'ın barındırdığı çalıştırıcılarda kare teslimi çalıştırmadan çalıştırmaya değişir (aynı commit karelerin %2 ile %24'ünü düşürdü), bu yüzden orada teslim denetimleri iş özetinde raporlanır ama zorunlu tutulmaz. Ana iş parçacığı iş bütçesi her çalıştırıcıda kesin bir eşik olarak kalır; bütün kare denetimleri yerelde ve kendi barındırılan çalıştırıcılarda zorunludur ([docs/performance.md](docs/performance.md), "Frame delivery on hosted runners").
- **Kabul edilen oturum kalıntıları:** iki nadir çok sekmeli durum düzeltilmek yerine kabul edilmiştir: bir sekme devir sırasında kapanınca yapılan fazladan ve zararsız bir yenileme, ve onay isteği çevrimdışıyken başarısız olduğunda devraldığı oturumu koruyan bir sekme ([ADR 0010](docs/adr/0010-browser-session-handling.md), [ADR 0018](docs/adr/0018-release-decisions-and-accepted-deviations.md)).
- **Demo verisi:** demo hesapları ve parolaları herkese açıktır; `demo` ve `seed` yalnızca yerel veritabanları içindir.

## Proje yapısı

```text
lattice/
├── backend/               Django projesi: uygulamalar (accounts, workspaces, maps, operations, exports, realtime), common/, config/, scripts/, tests/
├── frontend/              Angular uygulaması (core, shared, features), geliştirme proxy'si, edge imajı, Playwright testleri
├── deploy/               Edge (nginx) yapılandırması ve denetimleri, üretim ortam değişkeni örneği
├── tools/codegen/         API tipleri ve mesaj doğrulayıcıları için TypeScript üreticisi
├── contracts/             OpenAPI sözleşmesi (üretilmiş), WebSocket protokolü, paylaşılan JSON Şemaları
├── docs/                  Mimari, ADR'ler, işletim kılavuzu, performans bütçeleri, güvenlik kontrol listesi, ekran görüntüleri
├── .github/workflows/     CI: ci iş akışı
├── compose.yaml           Geliştirme ortamı
├── compose.test.yaml      HTTPS edge'li yalıtılmış test ortamı
├── compose.prod.yaml      Üretim ortamı
├── tasks.py               Görev çalıştırıcı
└── .env.example
```

- `backend/` — Django projesi ve ayarları, `backend/apps/` altında `accounts`, `workspaces`, `maps`, `operations`, `exports` ve `realtime` uygulamaları, `backend/common/` altında paylaşılan yardımcılar (hatalar, sayfalama, ASGI gövde sınırı, e-posta, görevler, sağlık, günlükleme), Celery yapılandırması, konteyner imajı tanımı ve Python bağımlılık yapılandırması.
- `frontend/` — Angular uygulaması (HTTP ve oturum katmanı için `src/app/core`, arayüz kiti ve tema için `src/app/shared`, ekranlar için `src/app/features`), geliştirme proxy'si, edge imajı tanımı (`frontend/Dockerfile`) ve Playwright tarayıcı testleri.
- `deploy/nginx/` — edge'in nginx yapılandırması, `index.html` içindeki satır içi betiği kaldıran bir derleme adımı, test ortamı için kendinden imzalı sertifika betiği ve `check_edge.py`, `check-csp.mjs` ile `check_edge_logs.py` denetimleri; `deploy/prod.env.example` üretim ortam değişkenleri şablonudur.
- `tools/codegen/` — OpenAPI'den API tipleri üreten TypeScript araçları (çıktı: `frontend/src/app/core/http/api.types.ts`).
- `contracts/` — REST API'nin OpenAPI sözleşmesi (`contracts/openapi.yaml`, üretilmiştir, elle düzenlenmez), işlem protokolü (`contracts/ws-protocol.md`) ve işlemlerle harita durumunun JSON Şemaları (`contracts/shared-types/`, arka uç modellerinden dışa aktarılır).
- `docs/` — mimari notları (`docs/architecture.md`), mimari karar kayıtları (`docs/adr/`), işletim kılavuzu (`docs/operations.md`), performans bütçeleri (`docs/performance.md`), güvenlik kontrol listesi (`docs/security-checklist.md`) ve README ekran görüntüleri (`docs/images/`).
- `compose.yaml`, `compose.test.yaml`, `compose.prod.yaml` — geliştirme, yalıtılmış test ve üretim servis ortamları.
- `tasks.py` — projeler arası görev çalıştırıcı.

## Dokümantasyon

| Belge | İçerik |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Bileşenler, arka uç yapısı, kimlik doğrulama, hız sınırları, haritalar ve işlemler, gerçek zamanlı katman, API uç noktaları, ön uç ve düzenleyici, edge, test katmanları |
| [docs/adr/README.md](docs/adr/README.md) | 0001-0018 numaralı mimari karar kayıtlarının dizini (monorepo, ASGI yığını, oturumlar, hız sınırları, sahiplik, davetler, sinyal store'ları, arayüz kiti, edge ve CSP, tarayıcı oturumları, eşzamanlılık, sıralama anahtarları, geri alma, istemci kimlikleri, gerçek zamanlı biletler, jeton kovası, istemci uzlaştırması ve SVG tuvali, yayın kararları ve kabul edilen sapmalar) ve her birinin karara bağladığı konular |
| [docs/operations.md](docs/operations.md) | Üretim ortamı: dağıtım, yapılandırma, vekil sunucu güveni, yedekleme, geri yükleme, yayın ve geri dönüş, duman testi |
| [docs/performance.md](docs/performance.md) | Performans bütçeleri: yöntem, nerede zorunlu tutuldukları, son sayılar |
| [docs/security-checklist.md](docs/security-checklist.md) | Güvenlik kontrol listesinin her maddesi; durumu ve kanıtıyla |
| [contracts/](contracts/) | `openapi.yaml` (üretilmiş), `ws-protocol.md`, `shared-types/` |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Dallar ve commit'ler, pull request öncesi kapılar, kurallar, sözleşme ve şema değişiklikleri, ham SQL envanteri |

Belgelerin hepsi İngilizcedir.

## Yapılandırma

Yerel ayarlar depo kökündeki `.env` dosyasına yazılır (bkz. [.env.example](.env.example)); görev çalıştırıcı bunları her komuta aktarır ve ortamda zaten tanımlı değişkenler önceliklidir.

### Portlar

| Servis | Varsayılan ana makine portu | Değiştirme |
| --- | ---: | --- |
| Angular geliştirme sunucusu | 4200 | `npm run start -- --port <port>` |
| Django arka ucu | 8000 | `LATTICE_BACKEND_PORT` |
| PostgreSQL | 5432 | `LATTICE_DB_PORT` |
| Redis | 6379 | `LATTICE_REDIS_PORT` |
| Mailpit web arayüzü | 8025 | `LATTICE_MAILPIT_UI_PORT` |
| Mailpit SMTP | 1025 | `LATTICE_MAILPIT_SMTP_PORT` |
| Test PostgreSQL | 55432 | `LATTICE_TEST_DB_PORT` |
| Test Redis | 56379 | `LATTICE_TEST_REDIS_PORT` |
| Test Mailpit web arayüzü | 58025 | `LATTICE_TEST_MAILPIT_UI_PORT` |
| Test Mailpit SMTP | 51025 | `LATTICE_TEST_MAILPIT_SMTP_PORT` |
| Test arka ucu | 58000 | `LATTICE_TEST_BACKEND_PORT` |
| Test edge (HTTPS) | 58443 | `LATTICE_TEST_EDGE_PORT` |
| Uçtan uca Angular sunucusu | 4300 | `E2E_PORT` |
| Uçtan uca sahte arka uç | 4301 | `E2E_STUB_PORT` |

Bir ana makine portu meşgulse, `.env` içinde ona karşılık gelen değişkeni ayarlayın. Örneğin PostgreSQL'in 5432 portu doluysa `LATTICE_DB_PORT=5433` ayarlayın ve `LATTICE_DATABASE_URL` içindeki portu da buna göre değiştirin; Redis için `LATTICE_REDIS_PORT` ve `LATTICE_REDIS_URL` ile aynısını yapın. Konteynerler iç portları kullanmaya devam eder, bu yüzden arka uç konteyneri etkilenmez. `lint`, `typecheck` ve `test` hedefleri yalnızca `LATTICE_TEST_*` port değişkenlerini dikkate alır. Compose portları loopback adresine bağlanır.

Angular geliştirme proxy'si (`frontend/proxy.conf.json`) her zaman `127.0.0.1:8000` adresini hedefler; `LATTICE_BACKEND_PORT` değerini değiştirirseniz bu dosyayı da düzenleyin.

### Ortam değişkenleri

`.env.example` geliştirme değerlerini listeler. Arka ucun çalışma zamanı ayarları `LATTICE_SECRET_KEY`, `LATTICE_DEBUG`, `LATTICE_ALLOWED_HOSTS`, `LATTICE_ALLOWED_ORIGINS`, `LATTICE_DATABASE_URL`, `LATTICE_REDIS_URL`, `LATTICE_LOG_LEVEL`, `LATTICE_EMAIL_URL`, `LATTICE_EMAIL_FROM`, `LATTICE_FRONTEND_URL` ve `LATTICE_DEV_INSECURE_COOKIE` ile aşağıdaki isteğe bağlı sınır değişkenlerinden okunur. Geliştirme Compose ortamı ayrıca `LATTICE_DB_NAME`, `LATTICE_DB_USER`, `LATTICE_DB_PASSWORD` ve yukarıdaki geliştirme port değişkenlerini okur. Test ortamı port değişkenleri `LATTICE_TEST_` önekini kullanır; buna, test arka ucunun izin verilen origin'lerinde ve ön uç URL'sinde de kullanılan edge HTTPS portu `LATTICE_TEST_EDGE_PORT` (varsayılan 58443) dahildir. `DJANGO_SETTINGS_MODULE` Django ayar katmanını seçer (`config.settings.dev`, `config.settings.prod` veya `config.settings.test`). `LATTICE_NODE_DIR` isteğe bağlı olarak Node.js ve npm içeren bir dizini gösterir. Alan sınırları, gösterilen varsayılanlara sahip isteğe bağlı değişkenlerdir: `LATTICE_MAX_NODES_PER_MAP` (10000 canlı düğüm), `LATTICE_MAX_TREE_DEPTH` (kök dahil 256 düzey), `LATTICE_MAX_LINKS_PER_MAP` (20000), `LATTICE_MAX_MAPS_PER_WORKSPACE` (1000, arşivlenmiş haritalar dahil), `LATTICE_MAX_NODE_TEXT_LENGTH` (2000 karakter), `LATTICE_MAX_LINK_LABEL_LENGTH` (200), `LATTICE_MAX_STYLE_BYTES` (4096) ve `LATTICE_MAX_SETTINGS_BYTES` (8192). Son dördü yalnızca düşürülebilir, bu varsayılanların üstüne asla çıkarılamaz. İki isteğe bağlı değişken daha dışa aktarmaları sınırlar: `LATTICE_MAX_EXPORT_BYTES` (en büyük dışa aktarma belgesi, varsayılan 67108864, 1 MiB ile 1 GiB arası) ve `LATTICE_MAX_CONCURRENT_EXPORTS` (kullanıcı başına süren dışa aktarmalar, varsayılan 2, 1 ile 20 arası). Hepsi ayarlandığında `compose.yaml` ve `compose.test.yaml` tarafından iletilir ve bunlarla ortamında ya da `.env` içinde başlatılan bir arka uç tarafından okunur. Mevcut süreç ortamı değerleri `.env` değerlerinden önceliklidir ve `.env` içindeki boş değerler ayarlanmamış sayılır.

Ayarlar başlangıçta doğrulanır; geçersiz değerler, değişkenin adını veren ama değerini vermeyen bir mesajla süreci durdurur. `LATTICE_SECRET_KEY` en az 32 karakter olmalıdır. `LATTICE_ALLOWED_HOSTS` ve `LATTICE_ALLOWED_ORIGINS` virgülle ayrılır; origin'ler yolu olmayan `scheme://host[:port]` biçimindedir. `LATTICE_DATABASE_URL` bir `postgresql://` URL'si, `LATTICE_REDIS_URL` ise bir `redis://` ya da `rediss://` URL'si olmalıdır. Bu URL'lerdeki sorgu seçenekleri bir izin listesine göre denetlenir, diğer her şey reddedilir. PostgreSQL `sslmode`, `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`, `application_name`, `connect_timeout` ve `target_session_attrs` kabul eder. Redis, `rediss://` gerektiren `ssl_cert_reqs`, `ssl_ca_certs` ve `ssl_check_hostname` kabul eder. `LATTICE_EMAIL_URL`, `console:` (mesajları stdout'a yazar; varsayılan) ya da bir ana bilgisayar, isteğe bağlı kimlik bilgileri ve port içeren, yolu ve sorgusu olmayan bir `smtp://`, `smtp+starttls://` veya `smtps://` URL'sidir; geliştirme ortamı onu Mailpit'e yönlendirir. `LATTICE_EMAIL_FROM` gönderen adresidir, örneğin `Lattice <no-reply@localhost>`. `LATTICE_FRONTEND_URL`, e-postayla gönderilen bağlantılarda kullanılan web uygulamasının origin'idir; ayarlanmadığında ilk izin verilen origin olur. `LATTICE_DEV_INSECURE_COOKIE` (varsayılan `false`) isteğe bağlıdır ve yalnızca geliştirme ayarlarınca dikkate alınır: `localhost` dışındaki ana bilgisayarlarda düz `http://` üzerinden geliştirme için yenileme çerezini `lattice_rt_dev` adlı, `Secure` olmayan bir çereze çevirir. Üretim ayar katmanı ayrıca hata ayıklama modunu, kısa ya da `insecure` önekli gizli anahtarları, joker ana bilgisayarları, HTTPS olmayan origin'leri, HTTPS olmayan bir ön uç URL'sini, `console:` e-posta URL'sini ve `LATTICE_DEV_INSECURE_COOKIE=true` değerini reddeder.

`lint`, `typecheck` ve `test` hedefleri arka ucu test ortamına işaret eden sabit bir yapılandırmayla çalıştırır, bu yüzden `.env` ve dışa aktarılmış `LATTICE_*` değerleri (`LATTICE_TEST_*` dışındakiler) onları etkilemez.

Örnek kimlik bilgileri yalnızca yerel geliştirme içindir. Dağıtılmış bir ortamda kullanmayın.

`.env.example` içinde gösterilen gerçek zamanlı ayarlar isteğe bağlıdır: `LATTICE_MAX_SOCKETS_PER_USER` (kullanıcı başına 10 açık soket), `LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND` (20), `LATTICE_RATE_LIMIT_OPERATIONS_BURST` (50), `LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND` (10), `LATTICE_RATE_LIMIT_PRESENCE_BURST` (10) ve `LATTICE_PRESENCE_TTL_SECONDS` (30). İşlem kovası REST gönderimleri, geri alma, yineleme ve WebSocket gönderimleri arasında paylaşılır; soket gönderimleri ayrıca bağlantı başına bir kova kullanır.

### Demo verisi (yalnızca yerel kullanım)

`uv run tasks.py seed`, geliştirme veritabanında doğrulanmış üç demo hesabı (`demo-owner@example.com`, `demo-editor@example.com`, `demo-viewer@example.com`, her çalışma alanı rolü için bir tane), `demo` kısa adlı bir çalışma alanı ve birkaç demo haritası oluşturur. Her zaman geliştirme ayarlarını kullanır, idempotenttir ve `--password <değer>`, yayımlanmış varsayılan yerine hesapların parolasını belirler. Hesaplar ve varsayılan parola herkese açıktır, bu yüzden bu hedefi yalnızca yerel bir geliştirme veritabanına karşı kullanın: alttaki yönetim komutu, `--allow-production` doğrudan `manage.py seed_demo`'ya verilmedikçe üretim ayarlarıyla çalışmayı reddeder. Bu bayrak önce bir uyarı yazar, çünkü çalıştırma demo hesaplarını oluşturur ya da yeniden etkinleştirir, parolalarını demo parolasına sıfırlar, e-postalarını doğrular ve rollerini verir; parolayı bilen herkes o hesaplarla giriş yapabilir.

## Katkı

Bu kişisel bir portfolyo projesidir ve şu an dışarıdan katkıya açık değildir; sorun bildirimleri ve öneriler memnuniyetle karşılanır. [CONTRIBUTING.md](CONTRIBUTING.md) iş akışını anlatır (İngilizce): her değişiklik için bir dal, küçük Conventional Commits (`feat`, `fix`, `docs`, `test`, `build`), pull request öncesi çalıştırılacak kapılar ve birleştirmeden önce yeşil CI. `contracts/openapi.yaml`, `contracts/shared-types/` ve üretilen TypeScript asla elle düzenlenmez; CI bunlar kodun ürettiğinden farklı olduğunda başarısız olduğu için onları `uv run tasks.py openapi` ile yeniden üretin.

## Lisans

[MIT Lisansı](LICENSE) ile yayımlanmıştır.
