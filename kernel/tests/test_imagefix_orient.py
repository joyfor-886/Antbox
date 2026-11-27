from kernel.engine.imagefix.orient import decide_orientation


def test_upright_text_suggests_keep():
    res = decide_orientation({"lines": 10, "score": 100.0}, {"lines": 2, "score": 4.0})
    assert res["suggestion"] == 0
    assert res["confidence"] > 0.9


def test_inverted_text_suggests_180():
    res = decide_orientation({"lines": 2, "score": 4.0}, {"lines": 12, "score": 140.0})
    assert res["suggestion"] == 180


def test_too_little_text_is_unknown():
    res = decide_orientation({"lines": 2, "score": 10.0}, {"lines": 2, "score": 8.0})
    assert res["suggestion"] is None


def test_close_scores_are_unknown():
    res = decide_orientation({"lines": 10, "score": 100.0}, {"lines": 9, "score": 90.0})
    assert res["suggestion"] is None
