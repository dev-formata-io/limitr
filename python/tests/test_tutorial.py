"""
The Python tutorial's programs (python/tutorial, and its Network and Router tracks in python/tutorial/network and
python/tutorial/router), each run as its chapter shows it and checked against what the chapter says it prints. The
Router track's programs call Claude with a key pasted in: here they call a stand-in API instead (the test's own setup,
put before each program), so a chapter that prints "something like" is checked for running and printing as many lines.
Run: python -m pytest
"""

import os
import pathlib
import re
import subprocess
import sys

import pytest

from test_router import FakeAPI

try:
    import anthropic
except ImportError:   # Python 3.9: the Anthropic SDK needs 3.10 or later
    anthropic = None

TUTORIAL = pathlib.Path(__file__).resolve().parent.parent / 'tutorial'
BLOCKS = re.compile(r'```(python|text)\n(.*?)```', re.S)


def programs(track: str = ''):
    """
    (program, expected output, exact): a python block that builds a Limitr, then the block after 'It prints:' (exact)
    or 'It prints something like:' (as many lines).
    """
    found = []
    for chapter in sorted((TUTORIAL / track).glob('[0-9][0-9]-*.md')):
        text = chapter.read_text(encoding='utf-8')
        program = None
        for m in BLOCKS.finditer(text):
            lang, body = m.group(1), m.group(2)
            before = text[:m.start()].rstrip()
            if lang == 'python':
                program = body if re.search(r'from limitr import (\w+, )*Limitr\b', body) and 'Limitr.cloud' not in body else None
            elif program is not None and (before.endswith('It prints:') or before.endswith('It prints something like:')):
                marks = [pytest.mark.skip('needs the anthropic package')] if 'import anthropic' in program and anthropic is None else []
                found.append(pytest.param(program, body.rstrip('\n'), before.endswith('It prints:'), marks=marks,
                                          id=f'{track + "/" if track else ""}{chapter.stem}-{len(found)}'))
                program = None
    return found


# Put before each Router program: its router calls the stand-in API (its Anthropic SDK client too), not Anthropic.
STAND_IN = """
import os as _os
from limitr import Limitr as _Limitr
_api = _os.environ['LIMITR_TUTORIAL_API']
_os.environ['ANTHROPIC_BASE_URL'] = _api
_router = _Limitr.router
def _stand_in(self, **init):
    self.doc.allow_private_network()
    init['providers'] = {'anthropic': {'url': _api}, **(init.get('providers') or {})}
    init['hosts'] = {'anthropic': [_api.split('//', 1)[1]], **(init.get('hosts') or {})}
    return _router(self, **init)
_Limitr.router = _stand_in
"""


def test_every_chapter_has_its_program():
    assert len(programs()) == 15
    assert len(programs('network')) == 6   # the Network track: chapters 2 to 7 (chapter 1 is prose)
    assert len(programs('router')) == 10   # the Router track (its Agent SDK chapter needs Claude Code: not run here)


@pytest.mark.parametrize('program,expected,exact', programs() + programs('network'))
def test_program_prints_what_the_chapter_says(program, expected, exact, tmp_path):
    script = tmp_path / 'example.py'
    script.write_text(program, encoding='utf-8')
    out = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, timeout=120, cwd=tmp_path)
    assert out.returncode == 0, out.stderr
    assert out.stdout.rstrip('\n') == expected


@pytest.fixture(scope='module')
def stand_in():
    api = FakeAPI(input_tokens=20, output_tokens=30, text='A short answer from the stand-in API.', tool_args={'city': 'Boston'})
    yield api
    api.close()


@pytest.mark.parametrize('program,expected,exact', programs('router'))
def test_router_program_runs_as_the_chapter_says(program, expected, exact, stand_in, tmp_path):
    script = tmp_path / 'example.py'
    script.write_text(STAND_IN + program, encoding='utf-8')
    env = {**os.environ, 'LIMITR_TUTORIAL_API': stand_in.url}
    out = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, timeout=120, cwd=tmp_path, env=env)
    assert out.returncode == 0, out.stderr
    printed = out.stdout.rstrip('\n')
    if exact:
        assert printed == expected
    else:
        assert len(printed.split('\n')) == len(expected.split('\n')), printed
