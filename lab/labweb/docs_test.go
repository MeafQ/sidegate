package main

import (
	"cmp"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"unicode"
)

// These read the repository's own documents as GitHub draws them: a document and its Russian twin, X.md and X.ru.md, hold
// the same sections, links and pictures, and every link leads somewhere.

type (
	heading struct {
		level int
		slug  string
	}
	// links are where a document's drawn links lead and images what it draws, each as often as it does, in order.
	// defined is what its reference definitions name, used or not.
	document struct {
		headings               []heading
		links, images, defined []string
	}
)

const (
	// An address in brackets, with a title or without.
	destination = `\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`
	quoted      = `\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>`
)

var (
	mdHeading     = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*$`)
	htmlHeading   = regexp.MustCompile(`<h([1-6])[^>]*>(.*?)</h[1-6]>`)
	htmlTag       = regexp.MustCompile(`<[^>]*>`)
	linkTarget    = regexp.MustCompile(`\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)`)
	codeSpan      = regexp.MustCompile("``.*?``|`[^`]*`")
	codeOrComment = regexp.MustCompile("``.*?``|`[^`]*`|<!--")
	mdDefinition  = regexp.MustCompile(`(?m)^ {0,3}\[([^\]]+)\]:\s*<?([^\s>]+).*$`)
	// Each by its address, as a tag, or by a definition's name, which is its second brackets or else its first. A link's
	// words may hold brackets of their own.
	image = regexp.MustCompile(`!\[[^\]]*\]` + destination + `|(?i:<img\b[^>]*?\ssrc` + quoted + `)|!\[([^\]]*)\](?:\[([^\]]*)\])?`)
	link  = regexp.MustCompile(`\[(?:[^\[\]]|\[[^\[\]]*\])*\]` + destination + `|(?i:<a\b[^>]*?\shref` + quoted + `)|\[([^\[\]]*)\](?:\[([^\[\]]*)\])?`)
	// A language badge's colour, by which the English/Russian badges say which one is open.
	langBadgeColour = regexp.MustCompile(`^(https://img\.shields\.io/badge/(?:English|%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9))-[0-9a-f]{6}\b`)
)

// slugOf is a heading's anchor, before the number a repeated one gets.
func slugOf(text string) string {
	text = htmlTag.ReplaceAllString(linkTarget.ReplaceAllString(text, "]"), "")
	return strings.Map(func(r rune) rune {
		switch {
		case r == ' ':
			return '-'
		case r == '-', r == '_', unicode.IsLetter(r), unicode.IsMark(r), unicode.IsNumber(r):
			return unicode.ToLower(r)
		}
		return -1
	}, text)
}

func parseDocument(text string) (d document) {
	taken := map[string]int{}
	add := func(level int, text string) {
		base := slugOf(text)
		slug := base
		for _, again := taken[slug]; again; _, again = taken[slug] {
			taken[base]++
			slug = fmt.Sprintf("%s-%d", base, taken[base])
		}
		taken[slug] = 0
		d.headings = append(d.headings, heading{level, slug})
	}

	commented := false
	uncommented := func(line string) (kept string) {
		for {
			if commented {
				_, rest, closed := strings.Cut(line, "-->")
				if !closed {
					return kept
				}
				line, commented = rest, false
			}
			at := codeOrComment.FindStringIndex(line)
			if at == nil {
				return kept + line
			}
			if commented = line[at[0]:at[1]] == "<!--"; commented {
				kept += line[:at[0]]
			} else {
				kept += line[:at[1]]
			}
			line = line[at[1]:]
		}
	}

	var prose strings.Builder
	fence := ""
	for line := range strings.Lines(text) {
		line = strings.TrimRight(line, "\r\n")
		if fence != "" {
			if mark := strings.TrimSpace(line); strings.HasPrefix(mark, fence) && strings.Trim(mark, fence[:1]) == "" {
				fence = ""
			}
			continue
		}
		line = uncommented(line)
		if mark := strings.TrimSpace(line); strings.HasPrefix(mark, "```") || strings.HasPrefix(mark, "~~~") {
			fence = mark[:len(mark)-len(strings.TrimLeft(mark, mark[:1]))]
			continue
		}
		if m := mdHeading.FindStringSubmatch(line); m != nil {
			add(len(m[1]), m[2])
		}
		for _, m := range htmlHeading.FindAllStringSubmatch(line, -1) {
			add(int(m[1][0]-'0'), m[2])
		}
		prose.WriteString(codeSpan.ReplaceAllString(line, "") + "\n")
	}

	rest := prose.String()
	label := func(text string) string { return strings.ToLower(strings.Join(strings.Fields(text), " ")) }
	defined := map[string]string{}
	for _, m := range mdDefinition.FindAllStringSubmatch(rest, -1) {
		d.defined = append(d.defined, m[2])
		if _, again := defined[label(m[1])]; !again {
			defined[label(m[1])] = m[2]
		}
	}
	rest = mdDefinition.ReplaceAllString(rest, "")
	/* Images first, since a link may be drawn as one. */
	for _, drawn := range []struct {
		form *regexp.Regexp
		into *[]string
	}{{image, &d.images}, {link, &d.links}} {
		for _, m := range drawn.form.FindAllStringSubmatch(rest, -1) {
			if to := cmp.Or(m[1], m[2], m[3], defined[label(cmp.Or(m[5], m[4]))]); to != "" {
				*drawn.into = append(*drawn.into, to)
			}
		}
		rest = drawn.form.ReplaceAllString(rest, "")
	}
	return d
}

// repoFiles names every file of the repository, new ones included. Git's list spells each as it is stored, where a Mac's
// disk would take a link in the wrong case.
func repoFiles(t *testing.T) (files []string) {
	t.Helper()
	cmd := exec.Command("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	cmd.Dir = repo
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git ls-files: %v", err)
	}
	for f := range strings.SplitSeq(strings.TrimRight(string(out), "\x00"), "\x00") {
		if _, err := os.Lstat(filepath.Join(repo, f)); err == nil {
			files = append(files, f)
		}
	}
	return files
}

func repoDocuments(t *testing.T, files []string) map[string]document {
	t.Helper()
	docs := map[string]document{}
	for _, f := range files {
		if path.Ext(f) == ".md" {
			docs[f] = parseDocument(string(file(t, repo, path.Dir(f), path.Base(f))))
		}
	}
	return docs
}

// twinOf names a document's Russian twin.
func twinOf(name string) string { return strings.TrimSuffix(name, ".md") + ".ru.md" }

// eachTwin runs f over every document that has a Russian twin.
func eachTwin(t *testing.T, docs map[string]document, f func(t *testing.T, name string, en, ru document)) {
	t.Helper()
	pairs := 0
	for name, en := range docs {
		if ru, ok := docs[twinOf(name)]; ok {
			pairs++
			t.Run(name, func(t *testing.T) { f(t, name, en, ru) })
		}
	}
	if pairs == 0 {
		t.Fatal("no document has a Russian twin")
	}
}

// localLink is the repository file a document's link names, "" for one that leaves the repository, and its anchor.
func localLink(from, link string) (target, fragment string, err error) {
	u, err := url.Parse(link)
	if err != nil {
		return "", "", err
	}
	if u.Scheme != "" || u.Host != "" {
		return "", "", nil
	}
	if u.Path == "" {
		return from, u.Fragment, nil
	}
	if strings.HasPrefix(u.Path, "/") {
		return strings.TrimPrefix(path.Clean(u.Path), "/"), u.Fragment, nil
	}
	return path.Join(path.Dir(from), u.Path), u.Fragment, nil
}

func TestDocsReadAsGitHubDrawsThem(t *testing.T) {
	for _, c := range []struct {
		name, text string
		want       document
	}{
		{"headings", "# `sidegate` & [CLI](a_(b).md): «Сеть»\n<h4>Fail_over</h4>\n```sh\n# not one\n```\n", document{
			headings: []heading{{1, "sidegate--cli-сеть"}, {4, "fail_over"}}, links: []string{"a_(b).md"}}},
		{"headings that repeat", "# Update\n# Update\n# Update-1\n# Update\n", document{
			headings: []heading{{1, "update"}, {1, "update-1"}, {1, "update-1-1"}, {1, "update-2"}}}},
		{"links", "[`x`](a.md#b \"title\") <a href=\"b.md\">b</a> <a href='c.md'>c</a> `[y](no.md)`\n```\n[x](no.md)\n```\n", document{
			links: []string{"a.md#b", "b.md", "c.md"}}},
		{"images", "![z](<a.png>) [![z](b.png)](b.md)\n<img src=\"c.png\"> <img\n  alt='' src='d.png'>\n", document{
			links: []string{"b.md"}, images: []string{"a.png", "b.png", "c.png", "d.png"}}},
		{"images by name", "![one][Pic  A] ![pic b][] <img src=\"e.png\"> ![pic c] ![none][gone] ![f](f.png)\n\n[pic a]: a.png\n[pic b]: b.png\n[pic c]: c.png\n[unused]: d.png\n", document{
			images: []string{"a.png", "b.png", "e.png", "c.png", "f.png"}, defined: []string{"a.png", "b.png", "c.png", "d.png"}}},
		{"links by name", "[one][A] [two][a] <a href=\"c.md\">c</a> [a][] [A] [![z](z.png)][a] [gone] [none][gone]\n\n[a]: a.md\n[unused]: b.md\n", document{
			links: []string{"a.md", "a.md", "c.md", "a.md", "a.md", "a.md"}, images: []string{"z.png"}, defined: []string{"a.md", "b.md"}}},
		{"links whose words hold brackets", "[a [b]](a.md) [b](b.md 'title') [c]( <c.md> (title) )\n", document{links: []string{"a.md", "b.md", "c.md"}}},
		{"what is never closed", "![x](a.png\n\n[y](b.md\n\n![z](c.png \"title\n\n<img src=\"d.png\"\n", document{}},
		{"a picture linked to and not drawn", "[a](a.png) <a href=\"b.png\">b</a>\n", document{links: []string{"a.png", "b.png"}}},
		{"comments", "<!-- ![a](no.png) --> ![b](b.png) <!--\n# Not one\n```\n<img src=\"no.png\">\n--> [c](c.md) `<!--` [d](d.md)\n", document{
			links: []string{"c.md", "d.md"}, images: []string{"b.png"}}},
	} {
		if got := parseDocument(c.text); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
	}
}

func TestDocsTwinsHoldTheSameSections(t *testing.T) {
	eachTwin(t, repoDocuments(t, repoFiles(t)), func(t *testing.T, name string, en, ru document) {
		for i := range max(len(en.headings), len(ru.headings)) {
			switch {
			case i >= len(en.headings):
				t.Fatalf("%s has %d headings and its Russian twin %d: #%s is the first past the end", name, len(en.headings), len(ru.headings), ru.headings[i].slug)
			case i >= len(ru.headings):
				t.Fatalf("%s has %d headings and its Russian twin %d: #%s is the first past the end", name, len(en.headings), len(ru.headings), en.headings[i].slug)
			case en.headings[i].level != ru.headings[i].level:
				t.Fatalf("heading %d of %s is level %d (#%s), and its Russian twin's level %d (#%s)", i+1, name, en.headings[i].level, en.headings[i].slug, ru.headings[i].level, ru.headings[i].slug)
			}
		}
	})
}

func TestDocsLinksLeadSomewhere(t *testing.T) {
	files := repoFiles(t)
	there := map[string]bool{".": true}
	for _, f := range files {
		for ; !there[f]; f = path.Dir(f) {
			there[f] = true
		}
	}
	docs := repoDocuments(t, files)
	for name, d := range docs {
		for _, link := range slices.Concat(d.links, d.images, d.defined) {
			target, fragment, err := localLink(name, link)
			switch {
			case err != nil:
				t.Errorf("%s links to %q: %v", name, link, err)
			case target == "":
			case !there[target]:
				t.Errorf("%s links to %q, and the repository has no %s", name, link, target)
			case fragment != "" && path.Ext(target) == ".md" && !slices.ContainsFunc(docs[target].headings, func(h heading) bool { return h.slug == fragment }):
				t.Errorf("%s links to %q, and %s has no such heading", name, link, target)
			}
		}
	}
}

const shotsDir = "docs/img"

// languageOf is the language a file of the repository comes in, "" for one that comes in no more than one. A picture of
// docs/img is NAME-ru.png in Russian, and NAME-en.png or NAME.png in English.
func languageOf(docs map[string]document, target string) string {
	_, twinned := docs[twinOf(target)]
	switch {
	case strings.HasSuffix(target, ".ru.md"), path.Dir(target) == shotsDir && strings.HasSuffix(target, "-ru.png"):
		return "ru"
	case twinned, path.Dir(target) == shotsDir:
		return "en"
	}
	return ""
}

// inEnglish names a document by its English twin and a picture without its language, so twins name the same ones.
func inEnglish(target string) string {
	if path.Dir(target) == shotsDir {
		name := strings.TrimSuffix(target, path.Ext(target))
		return strings.TrimSuffix(strings.TrimSuffix(name, "-ru"), "-en")
	}
	if name, russian := strings.CutSuffix(target, ".ru.md"); russian {
		return name + ".md"
	}
	return target
}

// strays names what a twin points at in the other language, and counts its links that switch to its own twin.
func strays(docs map[string]document, from, other string) (stray []string, switches int) {
	foreign := func(link string) bool {
		target, _, err := localLink(from, link)
		l := languageOf(docs, target)
		return err == nil && l != "" && l != languageOf(docs, from)
	}
	for _, link := range docs[from].links {
		if target, fragment, err := localLink(from, link); err == nil && target == other && fragment == "" {
			switches++
		} else if foreign(link) {
			stray = append(stray, link)
		}
	}
	for _, link := range docs[from].images {
		if foreign(link) {
			stray = append(stray, link)
		}
	}
	return stray, switches
}

// Each twin links to and shows what is in its own language, but for the one link that switches to the other.
func TestDocsTwinsKeepToTheirLanguage(t *testing.T) {
	docs := repoDocuments(t, repoFiles(t))
	eachTwin(t, docs, func(t *testing.T, name string, _, _ document) {
		for from, other := range map[string]string{name: twinOf(name), twinOf(name): name} {
			stray, switches := strays(docs, from, other)
			if len(stray) > 0 {
				t.Errorf("%s points at %q, in the other language", from, stray)
			}
			if switches != 1 {
				t.Errorf("%s links to %s %d times, and one link switches the language", from, other, switches)
			}
		}
	})
}

// places names where a document's links lead and what it draws, a heading by its place, so twins name the same ones.
func places(docs map[string]document, name string) (links, images []string) {
	named := func(all []string, isImage bool) (places []string) {
		for _, link := range all {
			place := link
			if isImage {
				place = langBadgeColour.ReplaceAllString(place, "$1")
			}
			if target, fragment, err := localLink(name, link); err == nil && target != "" {
				place = inEnglish(target)
				if fragment != "" {
					place += fmt.Sprintf("#%d", 1+slices.IndexFunc(docs[target].headings, func(h heading) bool { return h.slug == fragment }))
				}
			}
			places = append(places, place)
		}
		slices.Sort(places)
		return places
	}
	return named(docs[name].links, false), named(docs[name].images, true)
}

func TestDocsTwinsLinkToAndDrawTheSame(t *testing.T) {
	docs := repoDocuments(t, repoFiles(t))
	eachTwin(t, docs, func(t *testing.T, name string, _, _ document) {
		links, images := places(docs, name)
		ruLinks, ruImages := places(docs, twinOf(name))
		if !slices.Equal(links, ruLinks) {
			t.Errorf("%s and its Russian twin link to different places, #n being a document's nth heading:\n%s\n%s", name, strings.Join(links, " "), strings.Join(ruLinks, " "))
		}
		if !slices.Equal(images, ruImages) {
			t.Errorf("%s and its Russian twin draw different images:\n%s\n%s", name, strings.Join(images, " "), strings.Join(ruImages, " "))
		}
	})
}

// The rules above, over twins with a fault each.
func TestDocsTwinsFaultsAreSeen(t *testing.T) {
	const (
		badges = `<img src="icon.svg"> ![](https://img.shields.io/badge/English-7552db?style=a) `
		grey   = `<img src="icon.svg"> ![](https://img.shields.io/badge/English-27272a?style=a) `
		en     = badges + "[ru](a.ru.md) [b](b.md#two) ![](docs/img/x-en.png)\n"
		ru     = grey + "[en](a.md) [b](b.ru.md#два) ![](docs/img/x-ru.png)\n"
	)
	for _, c := range []struct {
		name, ru string
		stray    []string
		switches int
		links    bool
		images   bool
	}{
		{"none", ru, nil, 1, true, true},
		{"a switch only defined", grey + "[b](b.ru.md#два) ![](docs/img/x-ru.png)\n\n[en]: a.md\n", nil, 0, false, true},
		{"a switch by name", grey + "[en] [b](b.ru.md#два) ![](docs/img/x-ru.png)\n\n[en]: a.md\n", nil, 1, true, true},
		{"a switch used twice", grey + "[en] [en] [b](b.ru.md#два) ![](docs/img/x-ru.png)\n\n[en]: a.md\n", nil, 2, false, true},
		{"the other language's document", strings.Replace(ru, "b.ru.md#два", "b.md#two", 1), []string{"b.md#two"}, 1, true, true},
		{"the other language's picture", strings.Replace(ru, "x-ru", "x-en", 1), []string{"docs/img/x-en.png"}, 1, true, true},
		{"no icon", strings.Replace(ru, `<img src="icon.svg">`, "", 1), nil, 1, true, false},
		{"no badge", strings.Replace(ru, "![](https", "[](https", 1), nil, 1, false, false},
		{"a picture never closed", strings.Replace(ru, "x-ru.png)", "x-ru.png", 1), nil, 1, true, false},
	} {
		docs := map[string]document{
			"a.md": parseDocument(en), "a.ru.md": parseDocument(c.ru),
			"b.md": parseDocument("# One\n## Two\n"), "b.ru.md": parseDocument("# Один\n## Два\n"),
		}
		stray, switches := strays(docs, "a.ru.md", "a.md")
		if !slices.Equal(stray, c.stray) || switches != c.switches {
			t.Errorf("%s: got strays %q and %d switches, want %q and %d", c.name, stray, switches, c.stray, c.switches)
		}
		links, images := places(docs, "a.md")
		ruLinks, ruImages := places(docs, "a.ru.md")
		if got := slices.Equal(links, ruLinks); got != c.links {
			t.Errorf("%s: links the same is %v, want %v: %q and %q", c.name, got, c.links, links, ruLinks)
		}
		if got := slices.Equal(images, ruImages); got != c.images {
			t.Errorf("%s: images the same is %v, want %v: %q and %q", c.name, got, c.images, images, ruImages)
		}
	}
}

// shotsOf names the pictures of docs/img a document shows, in order.
func shotsOf(name string, d document) (shots []string) {
	for _, link := range d.images {
		if target, _, err := localLink(name, link); err == nil && path.Dir(target) == shotsDir {
			shots = append(shots, target)
		}
	}
	return shots
}

func TestDocsTwinsShowTheSamePictures(t *testing.T) {
	eachTwin(t, repoDocuments(t, repoFiles(t)), func(t *testing.T, name string, en, ru document) {
		slots := func(shots []string) (slots []string) {
			for _, shot := range shots {
				slots = append(slots, path.Base(inEnglish(shot)))
			}
			return slots
		}
		if inEn, inRu := slots(shotsOf(name, en)), slots(shotsOf(twinOf(name), ru)); !slices.Equal(inEn, inRu) {
			t.Errorf("%s shows %q, and its Russian twin %q", name, inEn, inRu)
		}
	})
}

func TestDocsShowEveryPicture(t *testing.T) {
	files := repoFiles(t)
	shown := map[string]bool{}
	for name, d := range repoDocuments(t, files) {
		for _, shot := range shotsOf(name, d) {
			shown[shot] = true
		}
	}
	for _, f := range files {
		if path.Dir(f) == shotsDir && !shown[f] {
			t.Errorf("no document shows %s", f)
		}
	}
}
