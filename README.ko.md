# Beside

Beside는 macOS Apple Silicon용 Firefox 기반 AI 브라우저 개발 미리보기입니다. 대화 패널, 같은 대화에서 이어지는 웹 작업, 명시한 탭·파일 첨부와 로컬 CLI를 제공합니다. API 제공자, ChatGPT 구독 연결, 사용자가 등록한 OpenAI 호환 서버를 지원합니다.

## v0.1.0 설치

[개발 미리보기 다운로드](https://github.com/GPLoyalist/Beside/releases/tag/v0.1.0)에서 DMG와 `SHA256SUMS`를 같은 폴더에 받으세요. 터미널에서 해당 폴더로 이동한 뒤 아래 명령을 실행하세요.

```sh
shasum -a 256 -c SHA256SUMS
```

DMG 이름 옆에 `OK`가 표시되면 DMG를 열고 Beside를 응용 프로그램 폴더로 드래그하세요. 검증에 실패하면 파일을 열지 마세요.

- Apple Silicon용 앱에 기록된 최소 버전은 macOS 13.5입니다. 실제 macOS 13.5 환경에서 실행은 검증하지 않았습니다.
- 앱은 임시 서명 상태입니다. Developer ID 서명과 Apple 공증이 없어 macOS가 실행을 차단할 수 있습니다.
- Node가 앱에 포함됩니다. 자동 업데이트를 지원하지 않으므로 새 버전은 [릴리스 목록](https://github.com/GPLoyalist/Beside/releases)에서 확인하세요.

## 사용과 개발

- [사용 및 모델 설정](docs/USAGE.md) · [CLI 예제](docs/CLI.md) · [알려진 제한](docs/KNOWN_ISSUES.md)
- [소스 빌드와 검증 범위](docs/BUILDING.md) · [제품 구조](docs/ARCHITECTURE.md) · [기여](CONTRIBUTING.md) · [보안 제보](SECURITY.md)

최신 소스로 빌드한 앱에서는 **설정 → 로컬 · 호환 API → 모델 세부 설정**에서 연결별로 컨텍스트 크기, 최대 출력, 이미지·브라우저 도구, 추론 강도와 단가를 지정할 수 있습니다. 한도를 비워 두면 서버 기본값을 따릅니다. 기존 연결은 **세부 설정**에서 수정할 수 있습니다. 이 기능은 v0.1.0 DMG에는 포함되지 않습니다.

직접 빌드하려면 Python 3.12.x, Docker Desktop, Xcode 명령줄 도구가 필요합니다. 저장소 루트에서 `python3.12 build/beside.py status`로 상태를 확인하고 `python3.12 build/beside.py run product`로 빌드합니다.

## 라이선스

자체 코드는 [GPL-3.0-or-later](LICENSE)로 제공하며 Firefox와 의존성의 원래 라이선스와 고지는 별도로 적용됩니다. [라이선스 적용 범위](docs/LICENSING.md)와 [배포본에 포함된 패키지의 미확인 고지 2건](THIRD_PARTY_NOTICES.md#open-notices-for-v010)을 확인하세요.
